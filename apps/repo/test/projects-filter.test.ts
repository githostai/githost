// A view's filter (projects-filter.ts) over items in hand: GitHub's syntax as a person types it, and
// what doesn't parse reported while the rest applies.
import { describe, expect, it } from "vitest";
import * as ProjectsFilter from "../src/projects/projects-filter.ts";
import * as Projects from "../src/projects/projects.ts";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const DAY = 86_400_000;

const person = (id: number, login: string): Projects.ProjectPerson => ({
  id,
  login,
  type: "User",
});

const fields: Projects.FieldVal[] = [
  {
    fieldId: 3,
    name: "Status",
    dataType: "SINGLE_SELECT",
    position: 3,
    options: [
      { id: "s1", name: "Todo", color: "GRAY", description: "" },
      { id: "s2", name: "In Progress", color: "YELLOW", description: "" },
    ],
    iteration: null,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    fieldId: 20,
    name: "Sprint",
    dataType: "ITERATION",
    position: 12,
    options: [],
    iteration: {
      startDay: 1,
      duration: 14,
      iterations: [
        { id: "i1", title: "Sprint 1", startDate: "2026-12-01", duration: 14 },
        { id: "i2", title: "Sprint 2", startDate: "2026-12-15", duration: 14 },
        { id: "i3", title: "Sprint 3", startDate: "2026-12-29", duration: 14 },
      ],
    },
    createdAt: 0,
    updatedAt: 0,
  },
  {
    fieldId: 21,
    name: "Estimate",
    dataType: "NUMBER",
    position: 13,
    options: [],
    iteration: null,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    fieldId: 2,
    name: "Assignees",
    dataType: "ASSIGNEES",
    position: 2,
    options: [],
    iteration: null,
    createdAt: 0,
    updatedAt: 0,
  },
];

function issue(
  itemId: number,
  f: Partial<Projects.ContentFacts>,
  values: Projects.ItemValue[] = [],
): Projects.ItemVal {
  return {
    itemId,
    content: {
      type: "Issue",
      facts: {
        repoId: 9,
        owner: "acme",
        repo: "web",
        number: itemId,
        isPull: false,
        title: "Issue " + String(itemId),
        state: "open",
        stateReason: null,
        merged: false,
        type: null,
        author: person(1, "mona"),
        assignees: [],
        labels: [],
        milestone: null,
        parent: null,
        parentTitle: null,
        draft: false,
        linkedPulls: [],
        reviewers: [],
        subIssues: { total: 0, completed: 0 },
        createdAt: NOW - 30 * DAY,
        updatedAt: NOW,
        closedAt: null,
        ...f,
      },
    },
    creator: person(1, "mona"),
    position: itemId,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    movedAt: null,
    values,
  };
}

const label = (name: string) => ({ name, color: "ff0000", description: null });

const items: Projects.ItemVal[] = [
  issue(
    1,
    {
      title: "Fix the login page",
      labels: [label("bug")],
      assignees: [person(7, "octo")],
    },
    [
      { fieldId: 3, kind: "option", optionId: "s1" },
      { fieldId: 20, kind: "iteration", iterationId: "i2" },
      { fieldId: 21, kind: "number", number: 3 },
    ],
  ),
  issue(
    2,
    {
      title: "Design the board",
      labels: [label("ui")],
      state: "closed",
      type: "Feature",
    },
    [
      { fieldId: 3, kind: "option", optionId: "s2" },
      { fieldId: 20, kind: "iteration", iterationId: "i1" },
      { fieldId: 21, kind: "number", number: 8 },
    ],
  ),
  issue(3, {
    title: "Old chore",
    repo: "api",
    parent: 1,
    milestone: {
      number: 1,
      title: "v1 launch",
      description: null,
      dueOn: null,
      state: "open",
    },
    updatedAt: NOW - 10 * DAY,
  }),
];

function run(filter: string): { ids: number[]; errors: string[] } {
  const { match, errors } = ProjectsFilter.compile(filter, {
    fields,
    callerLogin: "octo",
    now: NOW,
  });
  return {
    ids: items.filter(match).map((i) => i.itemId),
    errors: errors.map((e) => e.qualifier),
  };
}

describe("a view's filter", () => {
  it("matches GitHub's qualifiers as a person types them", () => {
    expect(run("").ids).toEqual([1, 2, 3]);
    expect(run("login").ids).toEqual([1]);
    expect(run("the -board").ids).toEqual([1]);
    expect(run("is:open").ids).toEqual([1, 3]);
    expect(run("assignee:@me").ids).toEqual([1]);
    expect(run("label:bug,ui").ids).toEqual([1, 2]);
    expect(run("-label:bug").ids).toEqual([2, 3]);
    expect(run("repo:acme/api").ids).toEqual([3]);
    expect(run('milestone:"v1 launch"').ids).toEqual([3]);
    expect(run("type:feature").ids).toEqual([2]);
    expect(run("parent-issue:acme/api#1").ids).toEqual([3]);
    expect(run('status:"In Progress"').ids).toEqual([2]);
    expect(run("no:status").ids).toEqual([3]);
    expect(run("has:assignee").ids).toEqual([1]);
    expect(run("sprint:@current").ids).toEqual([1]);
    expect(run("sprint:@previous").ids).toEqual([2]);
    expect(run("sprint:@next").ids).toEqual([]);
    expect(run("estimate:>4").ids).toEqual([2]);
    expect(run("estimate:2..5").ids).toEqual([1]);
    expect(run("updated:<@today-7d").ids).toEqual([3]);
    expect(run("updated:@today").ids).toEqual([1, 2]);
  });

  it("reports what doesn't parse and applies the rest", () => {
    const r = run("login nosuchfield:x status:Nope is:weird updated:soon");
    expect(r.ids).toEqual([1]);
    expect(r.errors).toEqual([
      "nosuchfield:x",
      "status:Nope",
      "is:weird",
      "updated:soon",
    ]);
  });
});

describe("a reader's own day (#673)", () => {
  // 8 PM on December 28 in Los Angeles is already December 29 in UTC, and Sprint 3's first day.
  const evening = Date.parse("2026-12-29T04:00:00Z");
  const worked = issue(
    1,
    {
      title: "Worked on this afternoon",
      updatedAt: Date.parse("2026-12-28T18:00:00Z"),
    },
    [{ fieldId: 20, kind: "iteration", iterationId: "i2" }],
  );
  const ids = (filter: string, zone: string | undefined): number[] => {
    const { match } = ProjectsFilter.compile(filter, {
      fields,
      callerLogin: undefined,
      now: evening,
      zone,
    });
    return [worked].filter(match).map((i) => i.itemId);
  };

  it("takes @current and @today as the reader's, where the page says who's reading", () => {
    expect(ids("sprint:@current", "America/Los_Angeles")).toEqual([1]);
    expect(ids("updated:@today", "America/Los_Angeles")).toEqual([1]);
    expect(ids("updated:>=2026-12-28", "America/Los_Angeles")).toEqual([1]);
  });

  it("takes them as UTC's with no zone, as for a workflow or the API", () => {
    expect(ids("sprint:@current", undefined)).toEqual([]);
    expect(ids("updated:@today", undefined)).toEqual([]);
    expect(ids("updated:@today", "No/Such_Zone")).toEqual([]);
  });

  it("starts the reader's day at their midnight, east of UTC too", () => {
    // 00:30 on December 29 in Kiritimati (UTC+14) is 10:30 on the 28th in UTC.
    const early = Date.parse("2026-12-28T10:30:00Z");
    const { match } = ProjectsFilter.compile("updated:@today", {
      fields,
      callerLogin: undefined,
      now: early,
      zone: "Pacific/Kiritimati",
    });
    const at = (iso: string) => match(issue(2, { updatedAt: Date.parse(iso) }));
    expect(at("2026-12-28T10:05:00Z")).toBe(true);
    expect(at("2026-12-28T09:55:00Z")).toBe(false);
  });
});

describe("the filter's finer parts", () => {
  // Six two-week sprints, the third active on NOW (2026-12-16).
  const sprints: Projects.FieldIteration[] = [1, 2, 3, 4, 5, 6].map((n) => ({
    id: "t" + String(n),
    title: "Sprint " + String(n),
    startDate: new Date(Date.parse("2026-11-18T00:00:00Z") + (n - 1) * 14 * DAY)
      .toISOString()
      .slice(0, 10),
    duration: 14,
  }));
  const more: Projects.FieldVal[] = [
    {
      fieldId: 1,
      name: "Title",
      dataType: "TITLE",
      position: 1,
      options: [],
      iteration: null,
      createdAt: 0,
      updatedAt: 0,
    },
    {
      fieldId: 30,
      name: "Cycle",
      dataType: "ITERATION",
      position: 20,
      options: [],
      iteration: {
        startDay: 3,
        duration: 14,
        iterations: [...sprints].reverse(),
      },
      createdAt: 0,
      updatedAt: 0,
    },
    {
      fieldId: 31,
      name: "Note",
      dataType: "TEXT",
      position: 21,
      options: [],
      iteration: null,
      createdAt: 0,
      updatedAt: 0,
    },
    {
      fieldId: 32,
      name: "Sub-issues progress",
      dataType: "SUB_ISSUES_PROGRESS",
      position: 22,
      options: [],
      iteration: null,
      createdAt: 0,
      updatedAt: 0,
    },
    {
      fieldId: 33,
      name: "Linked pull requests",
      dataType: "LINKED_PULL_REQUESTS",
      position: 23,
      options: [],
      iteration: null,
      createdAt: 0,
      updatedAt: 0,
    },
  ];
  const pull = (number: number): Projects.LinkedPull => ({
    number,
    title: "Pull " + String(number),
    state: "open",
    merged: false,
    draft: false,
  });
  const inSprint = (n: number): Projects.ItemValue => ({
    fieldId: 30,
    kind: "iteration",
    iterationId: "t" + String(n),
  });
  const some: Projects.ItemVal[] = [
    issue(
      1,
      {
        title: "API: rate limits",
        state: "closed",
        stateReason: "completed",
        labels: [label("bug-report")],
        subIssues: { total: 4, completed: 1 },
        linkedPulls: [pull(12)],
      },
      [inSprint(1), { fieldId: 31, kind: "text", text: "needs support" }],
    ),
    issue(
      2,
      {
        title: "Docs for the API",
        state: "closed",
        stateReason: "not_planned",
        labels: [label("support")],
        subIssues: { total: 2, completed: 2 },
        linkedPulls: [pull(12), pull(14)],
      },
      [inSprint(3), { fieldId: 31, kind: "text", text: "Support" }],
    ),
    issue(3, { title: "Board API", stateReason: "reopened" }, [inSprint(4)]),
    issue(4, { title: "Old", state: "closed", stateReason: "duplicate" }, [
      inSprint(6),
    ]),
    issue(5, { title: "A pull", isPull: true }, [inSprint(2)]),
  ];
  const ids = (filter: string): number[] => {
    const { match, errors } = ProjectsFilter.compile(filter, {
      fields: more,
      callerLogin: "octo",
      now: NOW,
    });
    expect(errors).toEqual([]);
    return some.filter(match).map((i) => i.itemId);
  };
  const errorOf = (filter: string): string | undefined =>
    ProjectsFilter.compile(filter, {
      fields: more,
      callerLogin: "octo",
      now: NOW,
    }).errors[0]?.message;

  it("matches a free word where a word starts, in the title or a text field", () => {
    // "support" is item 1's Note ("needs support") and item 2's ("Support"), in no title.
    expect(ids("support")).toEqual([1, 2]);
    expect(ids("-support")).toEqual([3, 4, 5]);
    // At a word's start only: "api" is in 1, 2 and 3's titles, "pi" in none.
    expect(ids("api")).toEqual([1, 2, 3]);
    expect(ids("pi")).toEqual([]);
    // "rate" starts a word after "API: "; "ates" doesn't.
    expect(ids("rate")).toEqual([1]);
    expect(ids("ates")).toEqual([]);
    expect(ids("sup*rt")).toEqual([1, 2]);
    expect(ids('"needs sup"')).toEqual([1]);
    expect(ids("api support")).toEqual([1, 2]);
  });

  it("takes a closed issue's reason as GitHub spells it (#500)", () => {
    expect(ids("reason:completed")).toEqual([1]);
    expect(ids('reason:"not planned"')).toEqual([2]);
    expect(ids("reason:not-planned,duplicate")).toEqual([2, 4]);
    expect(ids("reason:reopened")).toEqual([3]);
    expect(ids("-reason:completed")).toEqual([2, 3, 4, 5]);
    expect(errorOf("reason:later")).toMatch(/reason: takes/);
  });

  it("offsets, ranges and compares iterations in their order (#501)", () => {
    expect(ids("cycle:@current")).toEqual([2]);
    expect(ids("cycle:@current+1")).toEqual([3]);
    expect(ids("cycle:@current-2")).toEqual([1]);
    expect(ids("cycle:@next+2")).toEqual([4]);
    expect(ids("cycle:@previous-1")).toEqual([1]);
    expect(ids("cycle:@current..@current+3")).toEqual([2, 3, 4]);
    expect(ids('cycle:"Sprint 2..Sprint 4"')).toEqual([2, 3, 5]);
    expect(ids("cycle:<@current")).toEqual([1, 5]);
    expect(ids("cycle:<=@current")).toEqual([1, 2, 5]);
    expect(ids("cycle:>@current")).toEqual([3, 4]);
    expect(ids('cycle:>="Sprint 4"')).toEqual([3, 4]);
    expect(ids("cycle:*..@previous")).toEqual([1, 5]);
    // Past the last there's none: nothing matches, and nothing's wrong.
    expect(ids("cycle:@current+9")).toEqual([]);
    expect(ids("cycle:@current+9..*")).toEqual([]);
    expect(errorOf("cycle:@current+51")).toMatch(/50 iterations at most/);
    expect(errorOf("cycle:@later")).toMatch(/named by its title/);
  });

  it("says how far its keywords reach, for what's read before it's compiled", () => {
    expect(ProjectsFilter.iterationReach("@current-5")).toEqual({
      titles: [],
      back: 5,
      ahead: 0,
    });
    expect(ProjectsFilter.iterationReach("@previous-2..@next+3")).toEqual({
      titles: [],
      back: 3,
      ahead: 4,
    });
    // The whole is read too, as a title can hold "..".
    expect(ProjectsFilter.iterationReach("Sprint 1..Sprint 4")).toEqual({
      titles: ["Sprint 1..Sprint 4", "Sprint 1", "Sprint 4"],
      back: 0,
      ahead: 0,
    });
  });

  it("reads * as any run of characters in names and text (#502)", () => {
    expect(ids("label:*bug*")).toEqual([1]);
    expect(ids("label:*support")).toEqual([2]);
    expect(ids("label:bug")).toEqual([]);
    expect(ids("title:API*")).toEqual([1]);
    expect(ids("title:api")).toEqual([1, 2, 3]);
    expect(ids("note:*support")).toEqual([1, 2]);
    expect(ids("note:support")).toEqual([2]);
    expect(ids("repo:acme/w*")).toEqual([1, 2, 3, 4, 5]);
    expect(ids("author:m*")).toEqual([1, 2, 3, 4, 5]);
    expect(ids("cycle:Sprint*")).toEqual([1, 2, 3, 4, 5]);
    // A pattern's other characters are themselves: a dot is a dot.
    expect(ids("label:bug.report*")).toEqual([]);
  });

  it("compares sub-issue progress and linked pull requests (#503)", () => {
    expect(ids("sub-issues-progress:100")).toEqual([2]);
    expect(ids("sub-issues-progress:<50%")).toEqual([1]);
    expect(ids("sub-issues-progress:20..100")).toEqual([1, 2]);
    expect(ids("sub-issues-progress:*..30")).toEqual([1]);
    expect(ids("linked-pull-requests:#14")).toEqual([2]);
    expect(ids("linked-pull-requests:acme/web#12")).toEqual([1, 2]);
    expect(ids("linked-pull-requests:other/web#12")).toEqual([]);
    expect(ids("linked-pull-requests:>1")).toEqual([2]);
    expect(ids("linked-pull-requests:0")).toEqual([3, 4, 5]);
    expect(errorOf("linked-pull-requests:many")).toMatch(/pull request/);
  });
});

describe("a page whose texts will be asked for", () => {
  const from = (repoId: number, itemId: number) => issue(itemId, { repoId });

  it("ends before its items come from more repositories than one read takes", () => {
    const most = Projects.MAX_TEXT_REPOS;
    const each = Array.from({ length: most + 5 }, (_, i) => from(i + 1, i + 1));
    expect(Projects.withinTextRepos(each)).toEqual(each.slice(0, most));
    // Another item of a repository already counted still fits.
    const again = [...each.slice(0, most), from(1, 900), from(999, 901)];
    expect(Projects.withinTextRepos(again)).toEqual(again.slice(0, most + 1));
  });

  it("is whole when they come from few", () => {
    const few = Array.from({ length: 100 }, (_, i) => from((i % 3) + 1, i + 1));
    expect(Projects.withinTextRepos(few)).toEqual(few);
  });
});
