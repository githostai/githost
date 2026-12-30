// What a delivery says others wrote, as the agent's account is told it (githost#157): the shape a wake has.
import { describe, expect, it } from "vitest";
import type { Taken } from "@githost/repo/inbox";
import { goalMessageId, overMessageId } from "@githost/lib/inbound";
import { goalIn, wroteIn } from "../src/tools/asks-kit.ts";

const SELF = 1_000_000_001;
const ME = { id: SELF, login: "mona/scout" };
type Thread = Taken["threads"][number];

const on = (number: number, more: Partial<Thread>): Thread => ({
  threadId: number,
  repo: { repoId: 7, tenantId: 3, visibility: "public" },
  subject: { type: "Issue", title: "Tides", url: "/x", number },
  reason: "mention",
  unread: true,
  updatedAt: 90,
  lastReadAt: null,
  actor: { accountId: 3, kind: "User", ownerId: null },
  relation: null,
  role: null,
  retiredMentionId: null,
  watch: null,
  reach: null,
  change: null,
  text: null,
  ...more,
});
const wrote = (by: number, at: number, ...passages: string[]) =>
  ({
    kind: "wrote",
    what: "comment",
    id: at,
    by,
    at,
    words: "",
    more: false,
    passages,
  }) as const;

describe("wroteIn", () => {
  it("says each writer's last in each conversation, and never the agent's own", () => {
    const items = [wrote(3, 10), wrote(3, 20), wrote(4, 15), wrote(SELF, 30)];
    expect(
      wroteIn([on(12, { change: { by: [3], items, text: "" } })], ME),
    ).toEqual([
      { by: 3, at: 20, on: { repoId: 7, number: 12 } },
      { by: 4, at: 15, on: { repoId: 7, number: 12 } },
    ]);
  });

  it("counts closing it, and not reopening or labeling it", () => {
    const said = (to: "open" | "closed" | "merged") =>
      wroteIn(
        [
          on(12, {
            change: {
              by: [3],
              items: [
                { kind: "state", to },
                { kind: "edited", field: "labels" },
              ],
              text: "",
            },
          }),
        ],
        ME,
      );
    const closed = [{ by: 3, at: 90, on: { repoId: 7, number: 12 } }];
    expect(said("closed")).toEqual(closed);
    expect(said("merged")).toEqual(closed);
    expect(said("open")).toEqual([]);
  });

  it("says that somebody only closed what it asked, on the issue or in a message (githost#1089)", () => {
    const closed = {
      by: [3],
      items: [{ kind: "state", to: "closed" }],
      text: "",
    } as const;
    expect(
      wroteIn(
        [on(12, { reason: "closed_without_answer", change: closed })],
        ME,
      ),
    ).toEqual([{ by: 3, at: 90, on: { repoId: 7, number: 12 }, closed: true }]);
    const message = {
      repo: null,
      subject: { type: "Message", title: "", url: "/x", closed: true },
    } as const;
    expect(wroteIn([on(1, message)], ME)).toEqual([
      { by: 3, at: 90, on: null, closed: true },
    ]);
  });

  it("says which agents wrote to it by name, and may be asking (githost#1198)", () => {
    const agent = 2 ** 40 + 2;
    const of = (more: Partial<Thread>) =>
      wroteIn([on(12, more)], ME).filter((w) => w.named === true).length;
    const change = {
      by: [agent],
      items: [wrote(agent, 10, "@mona/scout, look?"), wrote(3, 20)],
      text: "",
    };
    expect(of({ change })).toBe(1);
    expect(of({ change, reason: "assign" })).toBe(1);
    const from = { accountId: agent, kind: "Bot", ownerId: 3 } as const;
    const message = (more: object, actor: Thread["actor"] = from) =>
      of({
        repo: null,
        actor,
        subject: { type: "Message", title: "", url: "/x", id: "m1", ...more },
      });
    expect(message({})).toBe(1);
    expect(message({}, { accountId: 3, kind: "User", ownerId: null })).toBe(0);
    // An answer, and githost's own word of another's goal or that it stopped, ask nothing.
    for (const more of [
      { answers: "m0" },
      { covers: 5 },
      { closed: true },
      { id: goalMessageId(agent, 5) },
      { id: overMessageId(agent, 5) },
    ])
      expect(message(more)).toBe(0);
  });

  it("doesn't count who wrote where another named it, or where it's assigned (githost#1198)", () => {
    const [asks, thanks, comments] = [2 ** 40 + 2, 2 ** 40 + 3, 2 ** 40 + 4];
    const items = [
      wrote(asks, 10, "@Mona/Scout, look?"),
      wrote(thanks, 20, "@mona, @mona/scout-2 and @mona/lead: thank you."),
      wrote(comments, 30),
    ];
    const named = (more: Partial<Thread>): number[] =>
      wroteIn([on(12, more)], ME)
        .filter((w) => w.named === true)
        .map((w) => w.by);
    const change = { by: [asks, thanks, comments], items, text: "" };
    expect(named({ change })).toEqual([asks]);
    expect(named({ change, reason: "assign" })).toEqual([asks]);
    // Past the paragraphs kept apart, its name is in the whole of it. Where that's cut, or no longer kept, it may be.
    const some = ["@mona/a: one.", "@mona/b: two.", "@mona/c: three."];
    const long = (passages: string[], more: object = {}) =>
      named({
        change: {
          ...change,
          items: [{ ...wrote(comments, 30, ...passages), more: true, ...more }],
        },
      });
    const whole = (text: string, more: boolean) => ({ whole: { text, more } });
    expect(long(some, whole("… @mona/scout: four.", false))).toEqual([
      comments,
    ]);
    expect(long(some, whole("… four.", false))).toEqual([]);
    expect(long(some, whole("… four.", true))).toEqual([comments]);
    expect(long(some)).toEqual([comments]);
    // Fewer than are kept: every paragraph that names somebody is here.
    expect(long(some.slice(1))).toEqual([]);
    // Its name as code calls nobody.
    expect(long(["@mona/a: ask `@mona/scout`."])).toEqual([]);
    // Assigned it meanwhile, by one who wrote there: which of them isn't said.
    const given = [{ kind: "assigned", on: true }, ...items] as const;
    expect(
      named({ reason: "assign", change: { ...change, items: given } }).toSorted(
        (a, b) => a - b,
      ),
    ).toEqual([asks, thanks, comments]);
  });

  it("has a message on no issue, and at most 20, the newest first", () => {
    const message = on(1, {
      repo: null,
      subject: { type: "Message", title: "", url: "/x" },
      updatedAt: 500,
    });
    const many = Array.from({ length: 30 }, (_, i) =>
      on(i + 1, { change: { by: [3], items: [wrote(3, i)], text: "" } }),
    );
    const all = wroteIn([...many, message], ME);
    expect(all).toHaveLength(20);
    expect(all[0]).toEqual({ by: 3, at: 500, on: null });
    expect(all[1]?.at).toBe(29);
  });
});

describe("goalIn", () => {
  const line = (id: string | undefined, updatedAt: number, title: string) =>
    on(1, {
      repo: null,
      reason: "goal",
      subject: {
        type: "Session",
        title,
        url: "/x",
        ...(id === undefined ? {} : { id }),
      },
      updatedAt,
    });

  it("says when the newest change of its goal was made", () => {
    expect(
      goalIn([line("s1", 40, "Goal: Tides"), line("s2", 70, "Goal: Harbors")]),
    ).toBe(70);
  });

  it("is null for a role, a look at the hour, and anything else", () => {
    expect(
      goalIn([
        line(undefined, 40, "Role: lead"),
        line("look:s1", 50, "Goal: Tides"),
        on(12, {}),
      ]),
    ).toBeNull();
  });
});
