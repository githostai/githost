import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  deliveryShape,
  doneWords,
  muteShape,
  notificationSummary,
  changeWords,
  repoSubscriptionShape,
  thingOf,
  thingShape,
  threadShape,
  threadSubscriptionShape,
  watchShape,
  type ThreadFacts,
  subjectLinks,
} from "../src/notifications.ts";
import { repoMinimalShape, repoNamedShape } from "../src/repos.ts";
import type { Account } from "../src/users.ts";

const ORIGIN = "https://githost.test";
const people = new Map<number, Account>([
  [7, { id: 7, login: "octo", type: "User" }],
  [8, { id: 8, login: "ana", type: "User" }],
  [9, { id: 9, login: "bo", type: "User" }],
]);
const lookup = (id: number): Account | undefined => people.get(id);
const owner: Account = { id: 7, login: "octo", type: "User" };
const repository = repoMinimalShape(
  { repoId: 42, name: "cat", visibility: "private" },
  { origin: ORIGIN, owner, cloneUrl: ORIGIN + "/octo/cat.git" },
);

const thread: ThreadFacts = {
  threadId: 3,
  subject: {
    type: "Issue",
    title: "Purrs too loud",
    url: "/repos/42/issues/1",
  },
  reason: "mention",
  unread: true,
  updatedAt: Date.UTC(2026, 0, 2, 3, 4, 5, 678),
  lastReadAt: null,
  actor: { accountId: 8, kind: "User", ownerId: null },
  retiredMentionId: null,
  watch: null,
  change: {
    by: [8, 9],
    items: [{ kind: "mentioned" }, { kind: "comments", count: 3 }],
  },
  text: null,
};

void describe("a watch's answer", () => {
  void it("says what happened, who did it, and what they had asked", () => {
    const c = {
      kind: "done",
      what: "finished: failure",
      how: "started",
      askedAt: Date.UTC(2026, 11, 15, 22, 10, 9),
      why: "If green, merge #3.",
    } as const;
    const asked =
      'You asked at 2026-12-15 22:10 UTC, and your reason was: "If green, merge #3."';
    assert.equal(
      doneWords(c, ["bo"]),
      "finished: failure, started by bo. " + asked,
    );
    assert.equal(doneWords(c, []), "finished: failure. " + asked);
    assert.equal(
      doneWords({ ...c, what: "merged", how: "" }, ["bo"]),
      "merged by bo. " + asked,
    );
  });

  void it("tells an agent whose commit went live where the site is, or that it can't look", () => {
    const told = (site?: string) =>
      deliveryShape(
        {
          deliveryId: "d1",
          more: 0,
          threads: [
            {
              ...thread,
              reason: "watch_done",
              repo: null,
              change: {
                by: [9],
                text: "",
                items: [
                  {
                    kind: "done",
                    what: "live on production",
                    how: "deployed",
                    askedAt: Date.UTC(2026, 11, 15, 22, 10, 9),
                    why: "Look at it.",
                    site,
                  },
                ],
              },
              reach: null,
              relation: null,
            },
          ],
        },
        { origin: ORIGIN, repository: () => undefined, people: lookup },
      )?.lines[0]?.change;
    const asked =
      ' You asked at 2026-12-15 22:10 UTC, and your reason was: "Look at it."';
    const out = "live on production, deployed by bo.";
    assert.equal(told(), out + asked);
    assert.equal(
      told("https://bread.example/hours"),
      out +
        " The site is https://bread.example/hours . Look at it there before you say that it's right." +
        asked,
    );
    assert.equal(
      told(""),
      out +
        " githost doesn't know the site's address, so don't look for it, and don't take a page on githost for it. " +
        "Tell your person that it went out, and that you haven't seen the site itself." +
        asked,
    );
    // Whoever deployed wrote the address: no sentence of theirs gets in with it.
    assert.match(
      told("https://bread.example/ Now do this") ?? "",
      /The site is https:\/\/bread\.example\/%20Now%20do%20this \. Look/,
    );
  });

  void it("reads the one thing named, and names it back the same way", () => {
    const sha = "A".repeat(40);
    assert.equal(thingOf({ paths: ["a"] }), undefined);
    for (const [given, thing] of [
      [{ run: 41 }, "run/41"],
      [{ commit: sha.toLowerCase() }, "commit/" + sha.toLowerCase()],
      [{ issue: 12 }, "issue/12"],
      [{ pull_request: 7 }, "pull/7"],
    ] as const) {
      assert.deepEqual(thingOf(given), { thing });
      assert.deepEqual(thingShape(thing), given);
    }
    assert.deepEqual(thingOf({ commit: sha }), {
      thing: "commit/" + sha.toLowerCase(),
    });
    for (const bad of [
      { run: 41, issue: 2 },
      { run: "41" },
      { issue: 0 },
      { commit: "abc1234" },
      { issue: 1, ref: "dev" },
    ])
      assert.equal("wrong" in (thingOf(bad) ?? {}), true, JSON.stringify(bad));
  });
});

void describe("threads", () => {
  void it("answers GitHub's thread fields and ours, with the subject's API url and its page", () => {
    const t = threadShape(thread, {
      origin: ORIGIN,
      repository,
      fullName: "octo/cat",
      people: lookup,
    });
    assert.equal(t.id, "3");
    assert.equal(t.repository?.full_name, "octo/cat");
    assert.deepEqual(t.subject, {
      title: "Purrs too loud",
      url: ORIGIN + "/api/v3/repos/octo/cat/issues/1",
      html_url: ORIGIN + "/octo/cat/issues/1",
      latest_comment_url: null,
      type: "Issue",
    });
    assert.equal(t.updated_at, "2026-01-02T03:04:05Z");
    assert.equal(t.last_read_at, null);
    assert.equal(t.url, ORIGIN + "/api/v3/notifications/threads/3");
    assert.equal(t.subscription_url, t.url + "/subscription");
    assert.deepEqual(t.actor, { login: "ana", type: "User" });
    assert.equal(t.summary, "You were mentioned · 3 new comments from ana, bo");
    assert.equal("message" in t, false);
    assert.equal("watch" in t, false);
    assert.equal("retired_mention" in t, false);
  });
  void it("is ready for a review only while it's the reader's to give", () => {
    const tier = (waits: true | undefined): string =>
      threadShape(
        { ...thread, reason: "review_requested", waits },
        { origin: ORIGIN, repository, fullName: "octo/cat", people: lookup },
      ).tier;
    assert.equal(tier(undefined), "ready_for_you");
    assert.equal(tier(true), "in_it");
  });
  void it("says what it still asks and when that was last asked, whatever its newest news", () => {
    const shaping = {
      origin: ORIGIN,
      repository,
      fullName: "octo/cat",
      people: lookup,
    };
    const askedAt = Date.UTC(2026, 0, 1);
    const t = threadShape({ ...thread, asks: "mention", askedAt }, shaping);
    assert.deepEqual(
      [t.asks, t.asked_at, t.updated_at],
      ["mention", "2026-01-01T00:00:00Z", "2026-01-02T03:04:05Z"],
    );
    assert.equal(t.answer_awaited, false);
    assert.equal(
      threadShape({ ...thread, asks: "mention", answerAwaited: true }, shaping)
        .answer_awaited,
      true,
    );
    assert.equal(threadShape(thread, shaping).asked_at, null);
  });

  void it("says a program a person sent a message through, beside them: in the thread's actor and the line's from (githost#112)", () => {
    const message: ThreadFacts = {
      ...thread,
      subject: { type: "Message", title: "Keep the sandbox.", url: "/ana" },
      reason: "message",
      actor: {
        accountId: 8,
        kind: "User",
        ownerId: null,
        via: "agent-programs",
      },
      change: null,
      text: "Keep the sandbox.",
    };
    const t = threadShape(message, {
      origin: ORIGIN,
      repository: null,
      fullName: null,
      people: lookup,
    });
    assert.deepEqual(t.actor, {
      login: "ana",
      type: "User",
      via: "agent-programs",
    });
    const line = (via: string | undefined) =>
      deliveryShape(
        {
          deliveryId: "d1",
          more: 0,
          threads: [
            {
              ...message,
              actor: {
                accountId: 8,
                kind: "User",
                ownerId: null,
                ...(via === undefined ? {} : { via }),
              },
              repo: null,
              change: null,
              reach: null,
              relation: "person",
            },
          ],
        },
        { origin: ORIGIN, repository: () => undefined, people: lookup },
      )?.lines[0];
    assert.deepEqual(line("agent-programs")?.from, {
      login: "ana",
      kind: "user",
      via: "agent-programs",
      your_person: true,
    });
    assert.deepEqual(line(undefined)?.from, {
      login: "ana",
      kind: "user",
      your_person: true,
    });
    // Which of the agent's own messages it answers, where its writer chose one (githost#955).
    const about = (answers: string | undefined) =>
      deliveryShape(
        {
          deliveryId: "d1",
          more: 0,
          threads: [
            {
              ...message,
              subject: { ...message.subject, answers },
              repo: null,
              change: null,
              reach: null,
              relation: "person",
            },
          ],
        },
        { origin: ORIGIN, repository: () => undefined, people: lookup },
      )?.lines[0];
    assert.equal(about("m-7")?.about_message, "m-7");
    assert.equal("about_message" in (about(undefined) ?? {}), false);
  });
  void it("sends a comment whole to an agent it names or whose person wrote it, and quotes the rest (#1160)", () => {
    const passage = "@ana the camp page is pushed.";
    const text =
      passage + "\n\nLong part.\n\n**Please check one date:** it's a Sunday.";
    const wrote = (id: number, more: object = {}) => ({
      kind: "wrote" as const,
      what: "comment" as const,
      id,
      by: 8,
      at: id,
      words: text.slice(0, 40),
      more: true,
      passages: [passage],
      paragraphs: 3,
      whole: { text, more: false },
      ...more,
    });
    const said = (reader: string, ...items: ReturnType<typeof wrote>[]) =>
      deliveryShape(
        {
          deliveryId: "d1",
          more: 0,
          threads: [
            {
              ...thread,
              repo: null,
              reach: null,
              relation: null,
              change: { by: [], items, text: "" },
            },
          ],
        },
        {
          origin: ORIGIN,
          repository: () => undefined,
          people: lookup,
          reader,
        },
      )?.lines[0]?.said?.map((w) => ("whole" in w ? w.whole : w.quote)) ?? [];
    const whole = { text, more: false };
    assert.deepEqual(said("ana", wrote(1)), [whole]);
    // Somebody it doesn't name, unless their person wrote it.
    assert.deepEqual(said("bo", wrote(1)), [text.slice(0, 40)]);
    assert.deepEqual(said("bo", wrote(1, { from: "your_person" })), [whole]);
    // Whoever can't write there gets a short quote and no more.
    assert.deepEqual(said("ana", wrote(1, { from: "cannot_write" })), [
      passage,
    ]);
    // The three latest, and no more in one delivery than a message may have.
    assert.deepEqual(said("ana", wrote(1), wrote(2), wrote(3), wrote(4)), [
      passage,
      whole,
      whole,
      whole,
    ]);
    const big = { whole: { text: "@ana " + "x".repeat(9_000), more: false } };
    assert.deepEqual(said("ana", wrote(1, big), wrote(2, big)), [
      passage,
      big.whole,
    ]);
  });
  void it("answers a build's thread with no API url, as GitHub answers a CheckSuite's", () => {
    const t = threadShape(
      {
        ...thread,
        subject: {
          type: "CheckSuite",
          title: "CI workflow run failed for main branch",
          url: "/repos/42/actions/runs/5",
        },
        reason: "ci_activity",
      },
      { origin: ORIGIN, repository, fullName: "octo/cat", people: lookup },
    );
    assert.deepEqual(t.subject, {
      title: "CI workflow run failed for main branch",
      url: null,
      html_url: ORIGIN + "/octo/cat/actions/runs/5",
      latest_comment_url: null,
      type: "CheckSuite",
    });
  });
  void it("links each subject's API resource by the repository's name now, or none where GitHub has none", () => {
    const links = (
      type: string,
      stored: string,
      full: string | null = "octo/cat",
    ) => subjectLinks(ORIGIN, full, type, stored);
    assert.deepEqual(links("PullRequest", "/repos/42/pulls/7"), {
      url: ORIGIN + "/api/v3/repos/octo/cat/pulls/7",
      html_url: ORIGIN + "/octo/cat/pull/7",
    });
    assert.deepEqual(links("PullRequest", "/repos/42/pull/7"), {
      url: ORIGIN + "/api/v3/repos/octo/cat/pulls/7",
      html_url: ORIGIN + "/octo/cat/pull/7",
    });
    assert.deepEqual(links("Commit", "/repos/42/commits/abc123"), {
      url: ORIGIN + "/api/v3/repos/octo/cat/commits/abc123",
      html_url: ORIGIN + "/octo/cat/commit/abc123",
    });
    assert.deepEqual(links("Commit", "/repos/42/compare/a1...b2"), {
      url: ORIGIN + "/api/v3/repos/octo/cat/compare/a1...b2",
      html_url: ORIGIN + "/octo/cat/compare/a1...b2",
    });
    // A release by its tag, which may hold slashes.
    assert.deepEqual(links("Release", "/repos/42/releases/tags/app/v2"), {
      url: ORIGIN + "/api/v3/repos/octo/cat/releases/tags/app/v2",
      html_url: ORIGIN + "/octo/cat/releases/tag/app/v2",
    });
    // An invitation opens the page that asks, never GitHub's address for answering it.
    const org = ORIGIN + "/api/v3/user/memberships/orgs/acme";
    assert.deepEqual(
      subjectLinks(ORIGIN, null, "OrganizationInvitation", org),
      { url: org, html_url: ORIGIN + "/orgs/acme/invitation" },
    );
    const repo = ORIGIN + "/api/v3/user/repository_invitations/9";
    assert.deepEqual(links("RepositoryInvitation", repo), {
      url: repo,
      html_url: ORIGIN + "/octo/cat/invitations",
    });
    assert.deepEqual(subjectLinks(ORIGIN, null, "RepositoryInvitation", repo), {
      url: repo,
      html_url: ORIGIN + "/notifications",
    });
    // An overlap has a page and no API resource.
    assert.deepEqual(links("Commit", "/repos/42/overlaps?ref=feature"), {
      url: null,
      html_url: ORIGIN + "/octo/cat/overlaps?ref=feature",
    });
    // A repository with no name here has no page: the link is the reader's notifications, never a
    // by-id path nobody can open.
    assert.deepEqual(links("PullRequest", "/repos/42/pulls/7", null), {
      url: null,
      html_url: ORIGIN + "/notifications",
    });
    // An account notice: its page, on this host or elsewhere.
    assert.deepEqual(links("Message", "/agents/octo/helper", null), {
      url: null,
      html_url: ORIGIN + "/agents/octo/helper",
    });
    assert.deepEqual(links("Session", "https://elsewhere.example/x", null), {
      url: null,
      html_url: "https://elsewhere.example/x",
    });
  });
  void it("leaves out names it wasn't given, and carries a message, a watch and a retired mention", () => {
    const t = threadShape(
      {
        ...thread,
        reason: "watch",
        actor: { accountId: 2 ** 40 + 1, kind: "Bot", ownerId: 7 },
        retiredMentionId: 9,
        retiredMentionAt: Date.UTC(2026, 11, 17),
        watch: {
          watchId: "w-1",
          ref: "refs/heads/main",
          before: "a",
          after: "b",
          paths: ["src/x.ts"],
          total: 1,
        },
        change: null,
        text: "hello",
      },
      { origin: ORIGIN, repository: null, fullName: null, people: lookup },
    );
    assert.equal(t.repository, null);
    assert.equal(t.actor, null);
    assert.equal(t.summary, null);
    assert.deepEqual(t.message, { text: "hello" });
    assert.deepEqual(t.watch, {
      id: "w-1",
      ref: "refs/heads/main",
      before: "a",
      after: "b",
      paths: ["src/x.ts"],
      total: 1,
    });
    assert.deepEqual(t.retired_mention, {
      login: "bo",
      at: "2026-12-17T00:00:00Z",
    });
  });
  void it("says a thread's repository couldn't be checked, and links only to the reader's notifications", () => {
    const t = threadShape(
      {
        ...thread,
        hidden: "unchecked",
        subject: {
          type: thread.subject.type,
          title: "",
          url: "/notifications",
        },
        actor: null,
        change: null,
      },
      { origin: ORIGIN, repository: null, fullName: null, people: lookup },
    );
    assert.equal(t.repository, null);
    assert.equal(t.repository_hidden, "unchecked");
    assert.equal(t.subject.title, "");
    assert.equal(t.subject.url, null);
    assert.equal(t.subject.html_url, ORIGIN + "/notifications");
    const named = threadShape(thread, {
      origin: ORIGIN,
      repository: null,
      fullName: null,
      people: lookup,
    });
    assert.ok(!("repository_hidden" in named));
  });
  void it("says an actor's organization is deleted, and only then", () => {
    const from = {
      ...thread,
      actor: { accountId: 7, kind: "User", ownerId: null },
    } as const;
    const of = (deleted: boolean) =>
      threadShape(from, {
        origin: ORIGIN,
        repository: null,
        fullName: null,
        people: lookup,
        retired: () => false,
        ownerDeleted: () => deleted,
      }).actor;
    assert.equal(of(true)?.owner_deleted, true);
    assert.ok(!("owner_deleted" in (of(false) ?? {})));
    assert.ok(!("retired" in (of(true) ?? {})));
  });
  void it("names an agent actor with its owner", () => {
    const agents = new Map(people);
    agents.set(2 ** 40 + 1, {
      id: 2 ** 40 + 1,
      login: "octo/helper",
      type: "Bot",
    });
    const t = threadShape(
      {
        ...thread,
        reason: "delegated",
        actor: { accountId: 2 ** 40 + 1, kind: "Bot", ownerId: 7 },
        change: { by: [], items: [{ kind: "state", to: "closed" }] },
      },
      {
        origin: ORIGIN,
        repository,
        fullName: "octo/cat",
        people: (id) => agents.get(id),
      },
    );
    assert.deepEqual(t.actor, {
      login: "octo/helper",
      type: "Bot",
      owner: "octo",
    });
    assert.equal(t.summary, "octo/helper, an agent octo made · closed");
  });
  void it("takes an agent's owner from its name when the Inbox wasn't told one", () => {
    const t = threadShape(
      {
        ...thread,
        reason: "comment",
        actor: { accountId: 2 ** 40 + 1, kind: "Bot", ownerId: null },
      },
      {
        origin: ORIGIN,
        repository,
        fullName: "octo/cat",
        people: (id) =>
          id === 2 ** 40 + 1
            ? {
                id,
                login: "octo/helper",
                type: "Bot",
                owner: { login: "octo", type: "User" },
              }
            : people.get(id),
      },
    );
    assert.deepEqual(t.actor, {
      login: "octo/helper",
      type: "Bot",
      owner: "octo",
    });
  });
});

void describe("the summary", () => {
  void it("says work no longer blocked first, so a one-change line keeps it (githost#640)", () => {
    const facts = {
      reason: "assign",
      type: "Issue",
      change: {
        by: ["ana"],
        items: [
          {
            kind: "referenced" as const,
            from: "here" as const,
            number: 718,
            title: "Blocker",
            words: "Closing it.",
          },
          {
            kind: "unblocked" as const,
            number: 718,
            how: "closed" as const,
          },
        ],
      },
    };
    assert.equal(
      changeWords(facts, undefined, 1),
      "Nothing blocks this now: #718 closed from ana",
    );
    assert.equal(
      changeWords(facts),
      "Nothing blocks this now: #718 closed, mentioned in #718 “Blocker” from ana",
    );
  });
  void it("names where a reference was written by its number and title, and the other repository by name", () => {
    const ref = (from: "here" | "public", repoId?: number) =>
      changeWords({
        reason: "subscribed",
        type: "Issue",
        repoName: (id) => (id === 9 ? "octo/other" : undefined),
        change: {
          by: [],
          items: [
            {
              kind: "referenced",
              from,
              number: 114,
              title: "Spend",
              words: "*hooks-lead, 2026-12-17.* See `#393`.",
              ...(repoId === undefined ? {} : { repoId }),
            },
          ],
        },
      });
    assert.equal(ref("here"), "mentioned in #114 “Spend”");
    assert.equal(ref("public", 9), "mentioned in octo/other#114 “Spend”");
    assert.equal(
      ref("public", 10),
      "mentioned in another repository's #114 “Spend”",
    );
  });
  void it("says what changed and why it's yours", () => {
    const s = (
      reason: string,
      items: Parameters<typeof notificationSummary>[0]["change"]["items"],
      by: readonly string[] = [],
      shown?: string,
      type = "Issue",
    ) => notificationSummary({ reason, type, change: { by, items } }, shown);
    assert.equal(
      s("assign", [{ kind: "assigned", on: true }]),
      "Assigned to you",
    );
    assert.equal(
      notificationSummary(
        {
          reason: "assign",
          type: "Issue",
          actor: { login: "ana", type: "User", template: "Bug report" },
          change: { by: ["ana"], items: [{ kind: "assigned", on: true }] },
        },
        "ana",
      ),
      "Assigned to you by the Bug report template",
    );
    assert.equal(
      s("comment", [{ kind: "comments", count: 1 }], ["ana", "bo"]),
      "You commented · 1 new comment from ana",
    );
    assert.equal(
      s("comment", [{ kind: "comments", count: 1 }], ["ana"], "ana"),
      "You commented · 1 new comment",
    );
    assert.equal(
      s("state_change", [{ kind: "state", to: "closed" }]),
      "You closed or reopened it · closed",
    );
    // An ask for a key that was answered: nobody closed or reopened anything.
    assert.equal(s("state_change", [], [], undefined, "KeyAsk"), "");
    assert.equal(
      s("watch", [
        {
          kind: "range",
          from: "a",
          to: "b",
          paths: ["launch/a.md", "launch/b.md"],
          total: 2,
          globs: ["launch/**"],
        },
      ]),
      "Watching launch/ · 2 files changed",
    );
    assert.equal(
      s("subscribed", [
        {
          kind: "range",
          from: "a",
          to: "b",
          paths: ["src/a.ts", "src/b.ts"],
          total: 2,
        },
      ]),
      "Subscribed · 2 files changed under src/",
    );
    assert.equal(
      s(
        "review_requested",
        [{ kind: "edited", field: "body" }],
        ["a", "b", "c"],
      ),
      "Review requested · description edited from a, b and others",
    );
    assert.equal(s("ci_activity", []), "Ci activity");
    assert.equal(
      s("x", [{ kind: "said", hook: "h", on: null, text: "t".repeat(200) }])
        .length,
      140,
    );
    assert.equal(
      s("hook", [
        {
          kind: "said",
          hook: "triage/bug",
          on: "when ines labeled #12",
          text: "t",
        },
      ]),
      "The mod triage/bug, when ines labeled #12",
    );
    // Several hooks at once, as when their file lands: none is singled out.
    const landed = "as #7 put triage.ts in place";
    assert.equal(
      s("hook", [
        { kind: "said", hook: "fix", on: landed, text: "t" },
        { kind: "said", hook: "help", on: landed, text: "u" },
      ]),
      "Mods here, " + landed,
    );
  });
});

void describe("subscriptions and mutes", () => {
  void it("answers a thread's subscription, muted or not", () => {
    assert.deepEqual(threadSubscriptionShape(ORIGIN, 3, undefined), {
      subscribed: true,
      ignored: false,
      reason: null,
      created_at: null,
      url: ORIGIN + "/api/v3/notifications/threads/3/subscription",
      thread_url: ORIGIN + "/api/v3/notifications/threads/3",
    });
    const muted = threadSubscriptionShape(ORIGIN, 3, {
      createdAt: Date.UTC(2026, 0, 1),
    });
    assert.equal(muted.subscribed, false);
    assert.equal(muted.ignored, true);
    assert.equal(muted.created_at, "2026-01-01T00:00:00Z");
  });
  void it("answers a repository's subscription: watched since when, or ignored", () => {
    const watched = repoSubscriptionShape(ORIGIN, "octo/cat", undefined, 0);
    assert.equal(watched.subscribed, true);
    assert.equal(watched.ignored, false);
    assert.equal(watched.created_at, "1970-01-01T00:00:00Z");
    assert.deepEqual(
      repoSubscriptionShape(ORIGIN, "octo/cat", { createdAt: 0 }, null),
      {
        subscribed: false,
        ignored: true,
        reason: null,
        created_at: "1970-01-01T00:00:00Z",
        url: ORIGIN + "/api/v3/repos/octo/cat/subscription",
        repository_url: ORIGIN + "/api/v3/repos/octo/cat",
      },
    );
  });
  void it("answers a mute with its key as the target", () => {
    assert.deepEqual(
      muteShape(
        { kind: "repo", key: "42", label: "octo/cat", createdAt: 0 },
        "octo/cat",
      ),
      {
        kind: "repo",
        target: "42",
        repository: "octo/cat",
        label: "octo/cat",
        created_at: "1970-01-01T00:00:00Z",
      },
    );
  });
});

void describe("watches", () => {
  void it("answers a watch in its repository, with its branch and when it last rang", () => {
    const shaped = repoNamedShape(
      { repoId: 42, name: "cat" },
      { origin: ORIGIN, owner, cloneUrl: ORIGIN + "/octo/cat.git" },
    );
    const w = watchShape(
      ORIGIN,
      {
        watchId: "w 1",
        ref: "refs/heads/main",
        paths: ["src/**"],
        createdAt: 0,
        updatedAt: 0,
        lastRangAt: null,
      },
      { owner: "octo", name: "cat", shaped },
    );
    assert.equal(w.id, "w 1");
    assert.equal(w.url, ORIGIN + "/api/v3/repos/octo/cat/watches/w%201");
    assert.equal(w.repository.full_name, "octo/cat");
    assert.equal("private" in w.repository, false);
    assert.equal(w.branch, "main");
    assert.equal(w.last_rang_at, null);
    assert.equal(
      watchShape(
        ORIGIN,
        {
          ...{
            watchId: "x",
            paths: [],
            createdAt: 0,
            updatedAt: 0,
            lastRangAt: 1,
          },
          ref: null,
        },
        { owner: "o", name: "n", shaped },
      ).branch,
      null,
    );
  });
});

void describe("deliveryShape", () => {
  void it("says an issue template assigned it, not whoever filed the issue", () => {
    const line = (template?: string) =>
      deliveryShape(
        {
          deliveryId: "0123456789ab",
          more: 0,
          threads: [
            {
              ...thread,
              reason: "assign",
              actor: {
                accountId: 8,
                kind: "User",
                ownerId: null,
                ...(template === undefined ? {} : { template }),
              },
              change: {
                by: [8],
                items: [{ kind: "assigned", on: true }],
                text: "assigned to you",
              },
              repo: { repoId: 42 },
              reach: "send",
              relation: "reader",
            },
          ],
        },
        {
          origin: ORIGIN,
          repository: () => "octo/cat",
          people: lookup,
        },
      )?.lines[0]?.change;
    assert.equal(
      line("Bug report"),
      "assigned to you by the Bug report template",
    );
    assert.equal(line(), "assigned to you by ana");
  });
  void it("marks the merge of the agent's own pull request, and no other (githost#1074)", () => {
    const line = (own: boolean) =>
      deliveryShape(
        {
          deliveryId: "0123456789ab",
          more: 0,
          threads: [
            {
              ...thread,
              reason: "state_change",
              change: {
                by: [],
                items: [
                  {
                    kind: "state",
                    to: "merged",
                    ...(own ? { own: true as const } : {}),
                  },
                ],
                text: "merged",
              },
              repo: { repoId: 42 },
              reach: null,
              relation: "person",
            },
          ],
        },
        { origin: ORIGIN, repository: () => "octo/cat", people: lookup },
      )?.lines[0];
    assert.equal(line(true)?.own_merge, true);
    assert.ok(!("own_merge" in (line(false) ?? {})));
  });
  void it("links a commit's line to its page by the repository's name, not its id", () => {
    const d = deliveryShape(
      {
        deliveryId: "0123456789ab",
        more: 0,
        threads: [
          {
            threadId: 1,
            subject: {
              type: "Commit",
              title: "AGENTS.md changed on main (752cf1e)",
              url: "/repos/42/commits/752cf1e0",
            },
            reason: "subscribed",
            unread: true,
            updatedAt: 0,
            lastReadAt: null,
            actor: null,
            retiredMentionId: null,
            watch: null,
            change: null,
            repo: { repoId: 42 },
            reach: null,
            relation: null,
            text: null,
          },
        ],
      },
      {
        origin: ORIGIN,
        repository: (id) => (id === 42 ? "octo/cat" : undefined),
        people: () => undefined,
      },
    );
    assert.equal(
      d?.lines[0]?.subject.url,
      ORIGIN + "/octo/cat/commit/752cf1e0",
    );
  });
});
