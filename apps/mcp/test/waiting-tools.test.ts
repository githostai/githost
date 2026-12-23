// What's waiting for a person, said in words (waiting-tools.ts): the agents that say a goal is done and wait on
// them, and nobody else's; then what asks for them by name.
import type * as Inbox from "@githost/repo/inbox";
import type { Listing } from "@githost/repo/tenant";
import { describe, expect, it } from "vitest";
import { PERSON, fakeWorld } from "./fakes.ts";
import { at, callTool } from "./rpc.ts";

const LEAD = 2 ** 40 + 9;

/** An agent of the person's that says its goal is done, unless `more` says otherwise. */
function agent(
  login: string,
  more: Partial<Listing.Listed> = {},
  goal: Partial<NonNullable<Listing.Listed["held"]>> = {},
): Listing.Listed {
  return {
    accountId: LEAD,
    login,
    name: "",
    createdAt: 1,
    path: "",
    depth: 0,
    creatorId: PERSON.id,
    headId: PERSON.id,
    created: 0,
    revokedAt: null,
    retiredAt: null,
    run: {
      state: "asleep",
      since: 1,
      session: "s",
      resting: null,
      cause: null,
      last: null,
    },
    goal: null,
    held: {
      state: "says_done",
      sentence: "Every street has its old names",
      setBy: PERSON.id,
      setAt: 1,
      claim: {
        at: 5,
        evidence: [{ kind: "pull_request", ref: "mona/kiosk#8" }],
      },
      lastCall: null,
      version: 3,
      idleSince: null,
      ...goal,
    },
    stop: null,
    asks: null,
    wroteBack: null,
    incident: null,
    offline: null,
    spend: null,
    choice: { model: null, effort: null, modelsAllowed: null, effortMax: null },
    machine: null,
    status: null,
    changedAt: 5,
    saidAt: 5,
    readyForYou: false,
    statusWithheld: false,
    unavailable: false,
    statusElsewhere: false,
    spendWithheld: false,
    goalWithheld: false,
    creatorLeft: false,
    mayCall: true,
    ...more,
  };
}

async function ask(
  agents: readonly Listing.Listed[],
  ready: Inbox.ReadyAnswer = { groups: [], more: false },
  next: string | null = null,
) {
  const w = fakeWorld({
    tenant: () => ({ status: 200, body: { agents, next, total: null } }),
    inbox: () => ({ status: 200, body: ready }),
    reads: () => ({
      status: 200,
      body: {
        asOf: 0,
        unread: { names: [], ids: [] },
        found: [
          {
            asked: "mona/kiosk",
            repo: {
              repoId: 8,
              name: "kiosk",
              ownerLogin: "mona",
              visibility: "private",
              archived: false,
            },
          },
        ],
      },
    }),
  });
  const r = await callTool(w, w.accounts.connector.token, "waiting_for_me", {});
  expect(at(r.body, "result", "isError")).toBeUndefined();
  return {
    text: String(at(r.body, "result", "content", 0, "text")),
    data: at(r.body, "result", "structuredContent"),
  };
}

describe("waiting_for_me", () => {
  it("puts who can't go on first, with what they need, one line for one cause, and leaves out one somebody stopped", async () => {
    const none = { held: null };
    const key = {
      cause: "no-key",
      about: "account:101",
      since: 2,
      until: null,
    };
    const { text, data } = await ask([
      agent("lead"),
      agent("spent", {
        ...none,
        spend: { spent: 5, budget: 5, allotted: 0, exhaustedAt: 9 },
      }),
      agent("a", { ...none, incident: key }),
      agent("b", { ...none, creatorId: LEAD, incident: key }),
      agent("halted", {
        ...none,
        stop: { at: 1, by: "mona", why: "Enough" },
        incident: key,
      }),
    ]);
    const lines = text.split("\n").filter((l) => l.startsWith("- "));
    expect(
      lines.map((l) => /^- (.*?) (?:can't go on|says)/.exec(l)?.[1]),
    ).toEqual(["a, b", "spent", "lead"]);
    expect(text).toContain("Once that's put right, they go on by themselves.");
    expect(text).toContain("It needs more budget");
    expect(text).not.toContain("halted");
    expect(at(data, "stuck", 0, "agents")).toEqual(["mona/a", "mona/b"]);
  });

  it("says to start one again whose start failed for want of a key, and only that one", async () => {
    const incident = {
      cause: "key-refused",
      about: "account:101",
      since: 2,
      until: null,
    };
    const run = { ...agent("x").run, state: "none" as const, session: null };
    const ended = await ask([agent("a", { held: null, incident, run })]);
    expect(ended.text).toContain("save a new one, then start it again");
    expect(ended.text).toContain("Once that's put right, start it again.");
    const asleep = await ask([agent("a", { held: null, incident })]);
    expect(asleep.text).toContain("save a new one, and it goes on by itself");
    expect(asleep.text).toContain(
      "Once that's put right, it goes on by itself.",
    );
  });

  it("says who can't go on without the person's answer, the longest waiting first, and not who asks someone else", async () => {
    const none = { held: null };
    const asks = (account: number, at: number, on: string) => ({
      asks: {
        account,
        at,
        on,
        repoId: null,
        thing: null,
        machine: null,
        machineName: null,
      },
    });
    const { text, data } = await ask([
      agent("lead"),
      agent("newer", { ...none, ...asks(PERSON.id, 20, "message") }),
      agent("older", { ...none, ...asks(PERSON.id, 10, "mention") }),
      agent("other", { ...none, ...asks(PERSON.id + 1, 5, "message") }),
      // For room on their own computer, which nobody has to answer (githost#763).
      agent("roomless", {
        ...none,
        asks: {
          account: PERSON.id,
          at: 1,
          on: "computer",
          repoId: null,
          thing: "full",
          machine: "studio",
          machineName: "studio",
        },
      }),
    ]);
    const lines = text.split("\n").filter((l) => l.startsWith("- "));
    expect(
      lines.map((l) => /^- (.*?) (?:can't go on|says)/.exec(l)?.[1]),
    ).toEqual(["older", "newer", "lead"]);
    expect(text).toContain("answer with `comment`");
    expect(text).toContain("`timeline` with this agent");
    expect(text).not.toContain("other can");
    expect(text).not.toContain("roomless");
    expect(at(data, "waiting_for_you", 0)).toMatchObject({
      agent: "mona/older",
      on: "mention",
    });
  });

  it("says who says a goal is done, what shows it, and the question, in words alone", async () => {
    const { text, data } = await ask([agent("lead")]);
    expect(text).toContain(
      "lead says its goal is done: Every street has its old names",
    );
    expect(text).toContain("mona/kiosk#8");
    expect(text).toContain("Is it done, or not yet, and why?");
    expect(text).toContain("/agents/mona/lead");
    expect(at(data, "says_done", 0, "agent")).toBe("mona/lead");
    expect(at(data, "says_done", 0, "version")).toBe(3);
  });

  it("leaves out what isn't theirs to answer: a goal still open, one that answers to another agent, a retired agent's", async () => {
    const { text } = await ask([
      agent("working", {}, { state: "working", claim: null }),
      agent("deeper", { creatorId: LEAD }, { setBy: LEAD }),
      agent("retired", { retiredAt: 9 }),
      agent("not-yours", { mayCall: false }),
      agent("none", { held: null }),
    ]);
    expect(text).toContain("Nothing is waiting for you.");
    // It doesn't claim more than it knows (githost#653).
    expect(text).toContain("ask what your agents last said to see");
  });

  it("says once what several computers with one name ask, with each one's page, and still lists every one", async () => {
    const from = (n: number, title: string) => ({
      kind: "transcripts" as const,
      key: "0|TranscriptAsk|" + String(n),
      repo: null,
      subject: {
        type: "TranscriptAsk" as const,
        title,
        url: "https://githost.test/settings/computers/" + String(n),
      },
      reason: "transcript_ask",
      at: n,
      by: null,
      read: false,
      asks: false,
      step: null,
      mentions: [],
    });
    const { text, data } = await ask([], {
      groups: [
        {
          kind: "transcripts",
          repoId: null,
          more: false,
          asks: [
            from(3, "Transcripts from laptop"),
            from(2, "Transcripts from desk"),
            from(1, "Transcripts from laptop"),
          ],
        },
      ],
      more: false,
    });
    expect(text.split("\n").filter((l) => l.startsWith("- "))).toEqual([
      "- 2 alike. Asks to read transcripts: Transcripts from laptop",
      "- Asks to read transcripts: Transcripts from desk",
    ]);
    for (const n of [1, 2, 3])
      expect(text).toContain("/settings/computers/" + String(n));
    expect([0, 1, 2].map((i) => at(data, "asks", i, "kind"))).toEqual([
      "transcripts",
      "transcripts",
      "transcripts",
    ]);
  });

  it("says what asks for them by name, where, with the words that do, and when it didn't look at everything", async () => {
    const { text, data } = await ask(
      [],
      {
        groups: [
          {
            kind: "mention",
            repoId: 8,
            more: true,
            asks: [
              {
                kind: "mention",
                key: "8:Issue:4",
                repo: null,
                subject: {
                  type: "Issue",
                  title: "Which spelling?",
                  url: "/repos/8/issues/4",
                  number: 4,
                },
                reason: "mention",
                at: 5,
                by: PERSON.id,
                read: false,
                asks: false,
                step: null,
                mentions: [
                  {
                    by: PERSON.id,
                    passages: ["@mona 1950 or 1900?"],
                    wrote: { what: "comment", id: 12 },
                  },
                ],
              },
            ],
          },
          {
            kind: "review",
            repoId: 8,
            more: false,
            asks: [
              {
                kind: "review",
                key: "8:PullRequest:5",
                repo: null,
                subject: {
                  type: "PullRequest",
                  title: "Old names",
                  url: "/repos/8/pulls/5",
                  number: 5,
                },
                reason: "review_requested",
                at: 6,
                by: PERSON.id,
                read: false,
                asks: false,
                step: null,
                mentions: [],
              },
            ],
          },
        ],
        more: false,
      },
      "next",
    );
    expect(text).toContain("Mentions you: Which spelling? (mona/kiosk)");
    expect(text).toContain("1950 or 1900?");
    expect(text).toContain("/mona/kiosk/issues/4");
    expect(text).toContain(
      "Your review is asked for: Old names (mona/kiosk), by mona",
    );
    expect(text).toContain("More waits in the Inbox");
    expect(text).toContain(
      "Only the 100 agents that changed last were looked at",
    );
    expect(at(data, "all_agents")).toBe(false);
  });
});
