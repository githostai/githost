import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { BOUNDS, listReady, readyThrough } from "../src/ready.ts";
import { readable } from "@githost/repo/reads";
import { namesOf } from "../src/names.ts";
import { MONA, ORIGIN, mona, within, world } from "./fakes.ts";

const status =
  (code: number, type: string) =>
  (e: unknown): boolean =>
    e instanceof HttpError && e.status === code && e.type === type;

void describe("listReady", () => {
  void it("answers the Inbox's asks in its order, as the caller reads their repositories now", async () => {
    const { deps, counts, inboxCalls } = world(mona);
    const ready = await listReady(deps, {});
    assert.deepEqual(
      inboxCalls.map((c) => c.path),
      ["/ready?limit=20&times=1"],
    );
    assert.deepEqual(
      ready.groups.map((g) => [
        g.kind,
        g.repository?.full_name ?? null,
        g.asks.map((a) => a.subject.title),
        g.more,
      ]),
      [
        // The account's own notice: no repository.
        ["failed", null, ["helper stopped"], false],
        ["review", "mona/kiosk", ["Fix it"], true],
        // A review in a repository she no longer reads is gone. In archived mona/old the invitation
        // still asks, the mention doesn't.
        ["invitation", "mona/old", ["Join"], false],
        // An invitation to a repository she can't read yet: it's how she's told of it.
        ["invitation", null, ["Join the secret"], false],
        // One to a repository deleted since is gone: there's nothing to accept.
        // Its owner couldn't be read just now: kept, and nothing said of it.
        ["mention", null, [""], false],
      ],
    );
    assert.equal(ready.more, true);
    // It opens the page that asks her, though she can't read the repository yet (#388).
    assert.equal(
      ready.groups[3]?.asks[0]?.subject.html_url,
      ORIGIN + "/hubber/secret/invitations",
    );
    assert.deepEqual(ready.groups[4]?.asks[0]?.subject, {
      title: "",
      type: "Issue",
      url: null,
      html_url: ORIGIN + "/notifications",
    });
    const review = ready.groups[1]?.asks[0];
    assert.deepEqual(review, {
      kind: "review",
      thread_id: null,
      reason: "review_requested",
      subject: {
        title: "Fix it",
        type: "PullRequest",
        url: ORIGIN + "/api/v3/repos/mona/kiosk/pulls/4",
        html_url: ORIGIN + "/mona/kiosk/pull/4",
      },
      ready_since: "2026-01-02T00:00:00Z",
      by: "hubber",
      agent_owner: null,
      mention: {
        author: "mona/helper",
        quote: "@mona went with one",
        html_url: ORIGIN + "/mona/kiosk/pull/4#issuecomment-40",
      },
      also_asking: [],
      read: true,
      asks: true,
      replied: false,
      step: null,
    });
    // Nothing is said of what couldn't be checked, what was written there included.
    assert.equal(ready.groups[4].asks[0].mention, null);
    assert.equal(ready.groups[4].asks[0].asks, false);
    assert.equal(ready.groups[2]?.repository?.archived, true);
    within(counts, BOUNDS.listReady, 3);
  });

  void it("counts the mentions nobody waits on, where the caller still reads and nothing is archived", async () => {
    const { deps } = world(mona);
    const seen = await listReady(deps, {});
    const repoOf = (name: string): number =>
      seen.groups.find((g) => g.repository?.full_name === name)?.repository
        ?.id ?? 0;
    const [kiosk, old] = [repoOf("mona/kiosk"), repoOf("mona/old")];
    const answer = await readyThrough(
      ORIGIN,
      {
        ready: () =>
          Promise.resolve({
            groups: [],
            more: false,
            mentioned: [kiosk, kiosk, old, 99_999],
            news: [kiosk, old, 99_999].map((repoId) => ({
              repoId,
              said: undefined,
              ask: {
                kind: "mention" as const,
                key: "k",
                repo: null,
                subject: {
                  title: "Pick one",
                  type: "Issue",
                  url: "/repos/" + String(repoId) + "/issues/4",
                },
                reason: "mention",
                by: MONA,
                at: 1,
                read: false,
                asks: false,
                step: null,
                mentions: [
                  {
                    by: MONA,
                    passages: ["@mona Shall I go on?"],
                    wrote: { what: "comment" as const, id: 40 },
                  },
                ],
              },
            })),
          }),
        readable: (ids) => readable(deps.reads, { names: [], ids }),
        accountId: MONA,
        names: (ids, repoIds) => namesOf(deps, repoIds, ids),
      },
      { waiting: true },
    );
    assert.equal(answer.mentioned, 2);
    // Their words too, only where the caller still reads, with who wrote them (#157).
    assert.deepEqual(answer.news, [
      {
        title: "Pick one",
        author: "mona",
        quote: "@mona Shall I go on?",
        assigned: false,
        html_url: ORIGIN + "/mona/kiosk/issues/4#issuecomment-40",
        at: "1970-01-01T00:00:00.001Z",
      },
    ]);
    // A caller who asked for everything is told of each, so there's no count.
    assert.equal(seen.mentioned, undefined);
  });

  void it("says who wrote where their words name only others, and that they assigned it only where they did (#157)", async () => {
    const { deps } = world(mona);
    const seen = await listReady(deps, {});
    const kiosk =
      seen.groups.find((g) => g.repository?.full_name === "mona/kiosk")
        ?.repository?.id ?? 0;
    const unread = (kind: "mention" | "assigned", passages: string[]) => ({
      repoId: kiosk,
      said: undefined,
      ask: {
        kind,
        key: kind,
        repo: null,
        subject: {
          title: "Pick one",
          type: "Issue" as const,
          url: "/repos/" + String(kiosk) + "/issues/4",
        },
        reason: kind,
        by: MONA,
        at: 1,
        read: false,
        asks: false,
        step: null,
        mentions: passages.map((words) => ({
          by: MONA,
          passages: [words],
          wrote: { what: "comment" as const, id: 41 },
        })),
      },
    });
    const answer = await readyThrough(
      ORIGIN,
      {
        ready: () =>
          Promise.resolve({
            groups: [],
            more: false,
            mentioned: [kiosk, kiosk],
            news: [
              unread("mention", ["@somebody-else Shall I go on?"]),
              unread("assigned", []),
            ],
          }),
        readable: (ids) => readable(deps.reads, { names: [], ids }),
        accountId: MONA,
        names: (ids, repoIds) => namesOf(deps, repoIds, ids),
      },
      { waiting: true },
    );
    const issue = ORIGIN + "/mona/kiosk/issues/4";
    assert.deepEqual(
      answer.news?.map((n) => [n.author, n.quote, n.assigned, n.html_url]),
      [
        ["mona", null, false, issue + "#issuecomment-41"],
        ["mona", null, true, issue],
      ],
    );
  });

  void it("passes kinds, limit and since to the Inbox, and refuses ones it doesn't have before any call", async () => {
    const { deps, inboxCalls } = world(mona);
    await listReady(deps, { kinds: ["review", "mention"], limit: 7, since: 5 });
    await listReady(deps, { waiting: true });
    assert.deepEqual(
      inboxCalls.map((c) => c.path),
      [
        "/ready?limit=7&since=5&times=1&kinds=review%2Cmention",
        "/ready?limit=20&times=1&waiting=1",
      ],
    );
    const fresh = world(mona);
    await assert.rejects(
      listReady(fresh.deps, { kinds: ["incident"] }),
      status(422, "validation"),
    );
    await assert.rejects(
      listReady(fresh.deps, { limit: 21 }),
      status(422, "validation"),
    );
    assert.equal(fresh.inboxCalls.length, 0);
  });

  void it("is 401 for an anonymous caller, before any call", async () => {
    const { deps, inboxCalls } = world();
    await assert.rejects(listReady(deps, {}), status(401, "unauthenticated"));
    assert.equal(inboxCalls.length, 0);
  });
});
