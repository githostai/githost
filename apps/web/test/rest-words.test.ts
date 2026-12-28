import assert from "node:assert/strict";
import { test } from "node:test";
import { askWords, type AskedThere } from "../src/lib/account/ask-words.ts";
import {
  restAsLeft,
  restIds,
  restMessages,
  restPlaces,
  restRepos,
  restReviewed,
  restShown,
  restWords,
  withMessages,
  type PullNow,
  type RestRead,
} from "../src/lib/account/rest-words.ts";

const who = (id: number) =>
  id === 7
    ? { login: "harbor/hooks-lead", href: "/agents/harbor/hooks-lead" }
    : undefined;
// 1 the reader reads; 2 they don't.
const repo = (id: number) => (id === 1 ? "harbor/host" : undefined);
const said = (r: ReturnType<typeof restWords>): string =>
  r === null
    ? ""
    : r.kind !== "waiting"
      ? r.kind
      : r.clauses
          .map(
            (c) =>
              c.words +
              (c.from === null ? "" : ` from ${c.from.text}`) +
              (c.on === null ? "" : c.pre + c.on.text) +
              c.after,
          )
          .join(" | ");
const rest = (o: Partial<RestRead>): RestRead => ({
  as: "waiting",
  on: [],
  at: 1,
  wakeAt: null,
  ...o,
});

/** Whose rests these are. */
const AGENT = 90;

void test("a key it asked for, and where it's for when that's one repository's", () => {
  const key = (repoId: number | null) =>
    said(
      restWords(
        rest({
          on: ["key"],
          what: [{ on: "key", account: 7, repoId, thing: null, asks: true }],
        }),
        who,
        repo,
      ),
    );
  assert.equal(key(null), "for a key from harbor/hooks-lead");
  assert.equal(
    key(1),
    "for a key from harbor/hooks-lead to use in harbor/host",
  );
  assert.equal(key(2), "for a key from harbor/hooks-lead");
  // Each ask is answered on the page of whose key it is, and one in a repository the reader can't open is nowhere.
  const at = (thing: string, repoId: number | null) => {
    const r = restWords(
      rest({
        on: ["key"],
        what: [{ on: "key", account: 7, repoId, thing, asks: true }],
      }),
      (id) => (id === 9 ? { login: "harbor", href: "/harbor" } : who(id)),
      repo,
    );
    return r?.kind === "waiting" ? r.clauses[0]?.answerAt : undefined;
  };
  assert.equal(at("key/r1.3", 1), "/harbor/host/settings/keys/asks/3");
  assert.equal(at("key/r2.3", 2), null);
  assert.equal(at("key/a7.4", null), "/settings/keys/asks/4");
  assert.equal(at("key/a9.5", null), "/orgs/harbor/settings/keys/asks/5");
  assert.equal(at("key/a8.5", null), null);
});

void test("who and what it waits on, people first, linked where the reader may read them", () => {
  const r = restWords(
    rest({
      on: ["check", "review", "message"],
      what: [
        { on: "review", account: 7, repoId: 1, thing: "pull/142" },
        { on: "check", account: null, repoId: 1, thing: "pull/142" },
        { on: "message", account: 7, repoId: null, thing: null },
      ],
    }),
    who,
    repo,
  );
  assert.equal(
    said(r),
    "for a review from harbor/hooks-lead on harbor/host#142 | for an answer from harbor/hooks-lead | for checks to finish on harbor/host#142",
  );
  assert.equal(
    r?.kind === "waiting" ? r.clauses[0]?.on?.href : "",
    "/harbor/host/pull/142",
  );
});

void test("a word to another agent that doesn't say it asks claims no wait, and one to a person still does (githost#1161)", () => {
  const AGENT = 1_073_741_830;
  const told = (account: number, more: { asks?: true; at?: number }) => {
    const r = restWords(
      rest({
        on: ["message"],
        what: [{ on: "message", account, repoId: null, thing: null, ...more }],
      }),
      () => ({ login: "harbor/lead", href: "/agents/harbor/lead" }),
      repo,
    );
    return r?.kind === "waiting" ? r.clauses[0]?.told : undefined;
  };
  assert.equal(told(AGENT, { at: 5 }), 5);
  assert.equal(told(AGENT, { at: 5, asks: true }), null);
  assert.equal(told(9, { at: 5 }), null);
});

void test("a repository the reader can't read isn't named, nor anything in it", () => {
  assert.equal(
    said(
      restWords(
        rest({
          on: ["review", "watch"],
          what: [
            { on: "review", account: 7, repoId: 2, thing: "pull/9" },
            { on: "watch", account: null, repoId: 2, thing: "run/41" },
          ],
        }),
        who,
        repo,
      ),
    ),
    "for a review from harbor/hooks-lead | on something it's watching",
  );
});

void test("an older rest says the kind alone; one it doesn't know says nothing; idle and stalled say so", () => {
  assert.equal(
    said(restWords(rest({ on: ["message"] }), who, repo)),
    "for an answer to a message",
  );
  assert.equal(restWords(rest({ on: ["telepathy"] }), who, repo), null);
  assert.equal(restWords(rest({ on: [] }), who, repo), null);
  assert.equal(said(restWords(rest({ as: "idle" }), who, repo)), "idle");
  assert.equal(said(restWords(rest({ as: "stalled" }), who, repo)), "stalled");
});

void test("what it watches: a run to finish, an issue to close", () => {
  assert.equal(
    said(
      restWords(
        rest({
          on: ["watch"],
          what: [{ on: "watch", account: null, repoId: 1, thing: "issue/12" }],
        }),
        who,
        repo,
      ),
    ),
    "for harbor/host#12 to close",
  );
});

void test("a commit it waits to see live, and where (#1138)", () => {
  assert.equal(
    said(
      restWords(
        rest({
          on: ["watch"],
          what: [
            {
              on: "watch",
              account: null,
              repoId: 1,
              thing: `live/east%2Fblue/${"a".repeat(40)}`,
            },
          ],
        }),
        who,
        repo,
      ),
    ),
    "for aaaaaaa in harbor/host to go out to east/blue",
  );
});

void test("the agent still at work on a goal it set, by name where the page has one", () => {
  const on = (account: number) =>
    said(
      restWords(
        rest({
          on: ["agent"],
          what: [{ on: "agent", account, repoId: null, thing: null }],
        }),
        who,
        repo,
      ),
    );
  assert.equal(on(7), "for harbor/hooks-lead to finish its goal");
  assert.equal(on(8), "for an agent to finish its work");
});

void test("on a page: whom it names join the page's names, links go to each, and what's in a repository waits", () => {
  const r = rest({
    on: ["review", "message"],
    what: [
      { on: "review", account: 7, repoId: 1, thing: "pull/142" },
      { on: "message", account: 9, repoId: null, thing: null },
    ],
  });
  assert.deepEqual(restIds(r), [7, 9]);
  assert.deepEqual(restIds(null), []);
  const names = (id: number) =>
    id === 7 ? "harbor/hooks-lead" : id === 9 ? "mara" : String(id);
  const shown = restShown(r, names);
  assert.equal(
    said(shown),
    "for a review from harbor/hooks-lead | for an answer from mara",
  );
  assert.ok(shown !== null && shown.kind === "waiting");
  assert.deepEqual(
    shown.clauses.map((c) => c.from?.href),
    ["/agents/harbor/hooks-lead", "/mara"],
  );
  // A name the page couldn't read is said as no one in particular.
  assert.equal(
    said(restShown(r, (id) => (id === 7 ? "someone" : String(id)))),
    "for a review | for an answer to a message",
  );
  assert.equal(restShown(null, names), null);
  // Its repositories join the page's one read of them; only those its reader can read are named.
  assert.deepEqual(restRepos(r), [1]);
  assert.deepEqual(restRepos(null), []);
  assert.equal(
    said(restShown(r, names, repo)),
    "for a review from harbor/hooks-lead on harbor/host#142 | for an answer from mara",
  );
  assert.equal(said(restShown(r, names, () => undefined)), said(shown));
});

void test("whose answer it can't go on without is said only where the agent said it was asking", () => {
  const on = (asks?: true) =>
    restWords(
      rest({
        on: ["message"],
        what: [{ on: "message", account: 7, repoId: null, thing: null, asks }],
      }),
      who,
      repo,
    );
  const asked = on(true);
  assert.equal(asked?.kind === "waiting" && asked.asking, "harbor/hooks-lead");
  const wrote = on();
  assert.equal(wrote?.kind === "waiting" && wrote.asking, null);
});

void test("once whoever it asked has written back, it waits for them no more, and says when they wrote (githost#666)", () => {
  const asked = (id: number, answeredAt?: number) => ({
    on: "mention",
    account: id,
    repoId: 1,
    thing: "issue/12",
    asks: true as const,
    ...(answeredAt === undefined ? {} : { answeredAt }),
  });
  const both = (id: number) => ({ login: `p${String(id)}`, href: "/p" });
  const read = (what: RestRead["what"], on = ["mention"]) => {
    const r = restWords(rest({ on, what: what ?? [] }), both, repo);
    return r?.kind === "waiting"
      ? { said: said(r), asking: r.asking, wroteBack: r.wroteBack }
      : r;
  };
  assert.deepEqual(read([asked(7)]), {
    said: "for an answer from p7 on harbor/host#12",
    asking: "p7",
    wroteBack: null,
  });
  assert.deepEqual(read([asked(7, 40)]), {
    said: "",
    asking: null,
    wroteBack: { login: "p7", at: 40 },
  });
  // It still waits for the other one it asked, and what they wrote isn't said over that.
  assert.deepEqual(read([asked(7, 40), asked(8)]), {
    said: "for an answer from p8 on harbor/host#12",
    asking: "p8",
    wroteBack: null,
  });
  // The last of them, with what else it waits on.
  assert.deepEqual(
    read(
      [
        asked(7, 40),
        asked(8, 50),
        { on: "check", account: null, repoId: 1, thing: "pull/3" },
      ],
      ["mention", "check"],
    ),
    {
      said: "for checks to finish on harbor/host#3",
      asking: null,
      wroteBack: { login: "p8", at: 50 },
    },
  );
});

void test("what the reader answered or put away isn't waited on, before the agent has read that", () => {
  const asked = {
    on: "mention",
    account: 7,
    repoId: 1,
    thing: "issue/12",
    asks: true,
    at: 10,
  } as const;
  const waits = rest({
    on: ["mention", "check"],
    what: [asked, { on: "check", account: null, repoId: 1, thing: "pull/3" }],
  });
  assert.deepEqual(restPlaces(waits, 7), [
    { repoId: 1, type: "Issue", number: 12 },
  ]);
  // Asked of somebody else, there's nothing in this reader's Inbox to look for.
  assert.deepEqual(restPlaces(waits, 8), []);
  const left = (over: { at: number; answered: boolean } | null) =>
    restWords(
      restAsLeft(
        waits,
        [{ repoId: 1, type: "Issue", number: 12, mentions: [], over }],
        7,
        AGENT,
      ) ?? waits,
      who,
      repo,
    );
  const open = left(null);
  assert.ok(open?.kind === "waiting" && open.asking === "harbor/hooks-lead");
  const answered = left({ at: 20, answered: true });
  assert.ok(answered?.kind === "waiting" && answered.asking === null);
  assert.deepEqual(answered.wroteBack, { login: "harbor/hooks-lead", at: 20 });
  assert.deepEqual(
    answered.clauses.map((c) => c.kind),
    ["check"],
  );
  const closed = left({ at: 20, answered: false });
  assert.ok(closed?.kind === "waiting" && closed.asking === null);
  assert.equal(closed.wroteBack, null);
  assert.deepEqual(
    closed.clauses.map((c) => c.kind),
    ["check"],
  );
  // Asked again since: it's open.
  const again = left({ at: 5, answered: true });
  assert.ok(again?.kind === "waiting" && again.asking === "harbor/hooks-lead");
});

void test("a question asked in a message is answered as its reader's Inbox says, whether or not the agent has read it", () => {
  const waits = rest({
    on: ["message"],
    what: [
      {
        on: "message",
        account: 7,
        repoId: null,
        thing: null,
        asks: true,
        at: 10_000,
      },
    ],
  });
  const sent = [
    { id: "before", at: 2_000 },
    { id: "question", at: 9_990 },
    { id: "another since", at: 60_000 },
  ];
  const asked = (r: RestRead, among: typeof sent, reader = 7) =>
    restMessages(withMessages(r, among, reader), reader);
  assert.deepEqual(asked(waits, sent), ["question"]);
  // Its time may be its turn's end, long after it asked: still the newest question by then.
  const late = rest({
    at: 50_000,
    on: ["message"],
    what: [
      { on: "message", account: 7, repoId: null, thing: null, asks: true },
    ],
  });
  assert.deepEqual(asked(late, sent), ["question"]);
  // Not this reader's, or none that it could be.
  assert.deepEqual(asked(waits, sent, 8), []);
  assert.deepEqual(asked(waits, sent.slice(2)), []);
  const left = (answeredAt: number | null, reader = 7) =>
    restWords(
      restAsLeft(
        withMessages(waits, sent, reader),
        [],
        reader,
        AGENT,
        answeredAt === null ? undefined : new Map([["question", answeredAt]]),
      ) ?? waits,
      who,
      repo,
    );
  const open = left(null);
  assert.ok(open?.kind === "waiting" && open.asking === "harbor/hooks-lead");
  const answered = left(20_000);
  assert.ok(answered?.kind === "waiting" && answered.asking === null);
  assert.deepEqual(answered.wroteBack, {
    login: "harbor/hooks-lead",
    at: 20_000,
  });
  const other = left(20_000, 8);
  assert.ok(other?.kind === "waiting" && other.asking === "harbor/hooks-lead");
});

void test("each question asked in a message is answered by itself (githost#955)", () => {
  const ask = (id: string, at: number) => ({
    on: "message",
    account: 7,
    repoId: null,
    thing: `message/${id}`,
    asks: true as const,
    at,
  });
  const waits = rest({
    on: ["message"],
    what: [ask("first", 10_000), ask("second", 20_000)],
  });
  // Each says which it was, so the conversation is looked at for neither.
  assert.deepEqual(
    restMessages(withMessages(waits, [{ id: "other", at: 5_000 }], 7), 7),
    ["first", "second"],
  );
  const left = (...answered: readonly string[]) =>
    restWords(
      restAsLeft(
        waits,
        [],
        7,
        AGENT,
        new Map(answered.map((id) => [id, 30_000])),
      ) ?? waits,
      who,
      repo,
    );
  const one = left("first");
  assert.ok(one?.kind === "waiting" && one.asking === "harbor/hooks-lead");
  assert.equal(one.asked?.since, 20_000);
  assert.equal(one.asked.message, "second");
  assert.equal(one.wroteBack, null);
  const both = left("first", "second");
  assert.ok(both?.kind === "waiting" && both.asking === null);
  assert.deepEqual(both.wroteBack, { login: "harbor/hooks-lead", at: 30_000 });
});

void test("a review that's in is waited for no more, whether or not the agent has read it (githost#1028)", () => {
  const waits = rest({
    on: ["review", "check"],
    what: [
      { on: "review", account: 7, repoId: 1, thing: "pull/142" },
      { on: "check", account: null, repoId: 1, thing: "pull/142" },
    ],
  });
  const now = (o: Partial<PullNow>) => {
    const pull: PullNow = {
      repoId: 1,
      number: 142,
      state: "open",
      reviewers: [],
      review: "none",
      mine: null,
      ...o,
    };
    const r = restWords(restReviewed(waits, [pull]) ?? waits, who, repo);
    assert.ok(r?.kind === "waiting");
    return [said(r), r.reviewed?.said, r.reviewed?.on.text];
  };
  const asked =
    "for a review from harbor/hooks-lead on harbor/host#142 | for checks to finish on harbor/host#142";
  const checks = "for checks to finish on harbor/host#142";
  assert.deepEqual(now({ reviewers: [8, 7] }), [asked, undefined, undefined]);
  // Asked again after a review, it waits again.
  assert.deepEqual(now({ reviewers: [7], review: "changes_requested" }), [
    asked,
    undefined,
    undefined,
  ]);
  for (const review of ["approved", "changes_requested", "commented"] as const)
    assert.deepEqual(now({ review }), [checks, review, "harbor/host#142"]);
  assert.deepEqual(now({ state: "merged", review: "approved" }), [
    checks,
    "merged",
    "harbor/host#142",
  ]);
  // The reader's own is said as theirs; one they gave before somebody else's isn't.
  const byReader = (mine: PullNow["mine"]) =>
    restReviewed(waits, [
      {
        repoId: 1,
        number: 142,
        state: "open",
        reviewers: [],
        review: "approved",
        mine,
      },
    ])?.what?.[0]?.reviewed?.byReader;
  assert.deepEqual(
    [byReader("approved"), byReader("changes_requested"), byReader(null)],
    [true, false, false],
  );
  // Nobody is asked any more, or it's closed: nothing came of it.
  assert.deepEqual(now({}), [checks, undefined, undefined]);
  assert.deepEqual(now({ state: "closed" }), [checks, undefined, undefined]);
  // One the page hasn't read stays as the agent said it.
  assert.deepEqual(now({ number: 9 }), [asked, undefined, undefined]);
  // In a repository the reader can't read, nothing says which.
  const there = rest({
    on: ["review"],
    what: [{ on: "review", account: 7, repoId: 2, thing: "pull/9" }],
  });
  assert.equal(
    restWords(
      restReviewed(there, [
        {
          repoId: 2,
          number: 9,
          state: "open",
          reviewers: [],
          review: "approved",
          mine: null,
        },
      ]) ?? there,
      who,
      () => undefined,
    ),
    null,
  );
});

void test("a question it asked the reader in a comment is said in its words, wherever in the comment it stands (githost#1160)", () => {
  const report = "The front page is up, and here is what changed. ".repeat(12);
  const question = "@mona Shall I take the old one down?";
  const inbox: AskedThere[] = [
    {
      repoId: 1,
      type: "Issue",
      number: 12,
      mentions: [
        {
          by: AGENT,
          passages: [question],
          wrote: { what: "comment", id: 31 },
          whole: { text: `${report}\n\n${question}`, paragraphs: 2 },
        },
      ],
      over: null,
    },
  ];
  const asked = (account: number, thing: string) => {
    const r = restWords(
      rest({
        on: ["mention"],
        what: [{ on: "mention", account, repoId: 1, thing, asks: true }],
      }),
      (id) =>
        id === 3
          ? { login: "mona", href: "/mona" }
          : id === 4
            ? { login: "ada", href: "/ada" }
            : undefined,
      repo,
      {
        askedOn: (id, on) =>
          id === 3 ? askWords(inbox, AGENT, on, "mona") : null,
      },
    );
    return r?.kind === "waiting" ? r.asked?.said : undefined;
  };
  // Linked at that comment, which may be far down the issue.
  assert.deepEqual(asked(3, "issue/12"), {
    words: "Shall I take the old one down?",
    href: "/harbor/host/issues/12#issuecomment-31",
    left: 1,
  });
  assert.equal(asked(3, "issue/13"), null);
  // Asked of somebody else: the reader's Inbox isn't where that is.
  assert.equal(asked(4, "issue/12"), null);
});
