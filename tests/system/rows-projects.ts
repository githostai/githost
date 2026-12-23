// A database Project, as an agent and a person organize one (docs/api/projects-v2.md): the Projects
// actions of the rows world (rows-world.ts). The Project is made with three fields, a board view and
// a draft before the actions run, so each action prices the use, not the setup. ACTIONS=projects
// node tests/system/rows-actions.ts prices these alone and prints what each answered.
import { outcomeOf } from "../../apps/web/src/lib/projects/moves.ts";
import { field } from "./rows.ts";
import type { Action, Agent } from "./rows-world.ts";

interface Access {
  /** The serve, and the person's sign-in to its web pages: a table's paste is a form there alone. */
  readonly base: string;
  readonly session: string;
  /** The person whose Project it is, and one of their repositories' names. */
  readonly me: Agent;
  readonly repo: string;
  readonly rest: (
    method: string,
    path: string,
    bearer: string,
    body?: unknown,
  ) => Promise<unknown>;
  readonly tool: (who: Agent, name: string, args: unknown) => Promise<unknown>;
}

const VIEW_READ =
  "name layout filter groupByFields(first:1){nodes{... on ProjectV2SingleSelectField{name}}} sortByFields(first:5){nodes{direction field{... on ProjectV2Field{name}}}} sliceByField{... on ProjectV2SingleSelectField{name}} fieldSums{count fields{... on ProjectV2Field{name}}} roadmap{zoom targetField{... on ProjectV2Field{name}}}";

/** The person's Project, as the round uses it. */
export interface Projects {
  /** What the round does to it, each action held whole. */
  readonly actions: readonly Action[];
  /**
   * Add `items` drafts, each with a Priority, Points and a Due date: the open items a view reads grow
   * as a real Project's do, so what grows with them shows on the grown repository.
   */
  readonly grow: (items: number) => Promise<void>;
}

/**
 * How many mutations one GraphQL document carries. A request may make at most 11 subrequests; 12
 * drafts added made 15, about one a mutation and three besides, and a value set may make more.
 */
const MUTATIONS = 6;

/** `items` in runs of at most `size`. */
function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

/** Make the Project; its actions, and how it grows. */
export async function projectActions({
  base,
  session,
  me,
  repo,
  rest,
  tool,
}: Access): Promise<Projects> {
  /** One GraphQL call as the person: what it answered at `path`, or a throw naming its errors. */
  const gql = async (query: string, ...path: string[]): Promise<unknown> => {
    const answer = await rest("POST", "/api/graphql", me.token, { query });
    const errors = field(answer, "errors");
    if (errors !== undefined)
      throw new Error(`graphql: ${JSON.stringify(errors).slice(0, 400)}`);
    return field(answer, "data", ...path);
  };
  const ownerId = String(await gql("{viewer{id}}", "viewer", "id"));
  const repositoryId = String(
    await gql(
      `{repository(owner:"${me.name}",name:"${repo}"){id}}`,
      "repository",
      "id",
    ),
  );
  const made = await gql(
    `mutation{createProjectV2(input:{ownerId:"${ownerId}",title:"Launch",repositoryId:"${repositoryId}"}){projectV2{id number}}}`,
    "createProjectV2",
    "projectV2",
  );
  const projectId = String(field(made, "id"));
  const number = Number(field(made, "number"));
  const newField = async (input: string, on: string): Promise<string> =>
    String(
      await gql(
        `mutation{createProjectV2Field(input:{projectId:"${projectId}",${input}}){projectV2Field{... on ${on}{id}}}}`,
        "createProjectV2Field",
        "projectV2Field",
        "id",
      ),
    );
  const priority = await newField(
    'dataType:SINGLE_SELECT,name:"Priority",singleSelectOptions:[{name:"P0",color:RED,description:""},{name:"P1",color:YELLOW,description:""}]',
    "ProjectV2SingleSelectField",
  );
  const points = await newField(
    'dataType:NUMBER,name:"Points"',
    "ProjectV2Field",
  );
  const due = await newField('dataType:DATE,name:"Due"', "ProjectV2Field");
  const board = String(
    await gql(
      `mutation{createProjectV2View(input:{projectId:"${projectId}",name:"Board",layout:BOARD_LAYOUT}){projectV2View{id}}}`,
      "createProjectV2View",
      "projectV2View",
      "id",
    ),
  );
  // A table filtered and not sorted, view 3: its page is read down the Project's order, looking at a
  // page of items and keeping those that match (githost#715), however many items are open.
  const open = String(
    await gql(
      `mutation{createProjectV2View(input:{projectId:"${projectId}",name:"Open",layout:TABLE_LAYOUT}){projectV2View{id}}}`,
      "createProjectV2View",
      "projectV2View",
      "id",
    ),
  );
  await gql(
    `mutation{updateProjectV2View(input:{viewId:"${open}",filter:"is:open"}){projectV2View{id}}}`,
  );
  const at = { owner: me.name, number };
  const item = Number(
    field(
      await tool(me, "project_add_item", { ...at, title: "Plan it" }),
      "item",
      "item",
    ),
  );
  const views = `/api/v3/users/${me.name}/projectsV2/${String(number)}/views`;
  let estimate = 0;
  let flip = false;
  let dateFields = 0;
  /** The date field project_change_field last renamed to Due, while it is so; 0 when none is. */
  let renamed = 0;
  // One item stays archived throughout, so project_archived lists it.
  const shelved = Number(
    field(
      await tool(me, "project_add_item", { ...at, title: "Shelved" }),
      "item",
      "item",
    ),
  );
  await tool(me, "project_set_item", { ...at, item: shelved, archived: true });
  const items = `/api/v3/users/${me.name}/projectsV2/${String(number)}/items`;
  // Issues to add three at a time, fresh each time: a batch prices adding, not finding them there.
  // As many as rows-actions.ts's runs take (a warm-up and REPEAT), or the rows suite's (a warm-up
  // and three rounds, twice, then a warm-up and three held whole: 12), whichever is more. The
  // person's write limit is lifted for the round (rows-world.ts).
  const pool: number[] = [];
  const uses = Math.max(Number(process.env.REPEAT ?? "3") + 1, 12);
  for (let i = 0; i < 3 * uses; i++)
    pool.push(
      Number(
        field(
          await rest(
            "POST",
            `/api/v3/repos/${me.name}/${repo}/issues`,
            me.token,
            {
              title: `To plan ${String(i + 1)}`,
            },
          ),
          "number",
        ),
      ),
    );

  const paste = await pasteAction({ base, session, me, repo, rest, gql });

  // What each action may cost whole (rows-world.ts Action's `rows`): docs/contributing/issues.md figure (a
  // list's page, setting an item, a field or a draft added, a view saved) where the action costs
  // less; where it costs more today, what it cost and a fifth, with §4's figure as its `design`,
  // which every run lists. An action §4 doesn't price (a batch add) is held the same way. What it
  // cost is the rows suite's own measurement (GitHub, 2026-12-19, after the Project's wake reads
  // its fields, options, iterations and views once each), on the grown repository after every
  // round: by then the round has added a date field each pass, three issues each batch and 288
  // drafts with values, so an item has more values to read than in rows-actions.ts's fresh Project,
  // and a use that grows with open items shows. A Project has at most
  // MAX_FIELDS (50) fields, so that stops. An MCP call's whole cost also includes the person's standing at the Tenant and the
  // rate charge at the Account, about 7 rows read.
  const LIST = { read: 100, written: 0 };
  // §4 prices setting an item per value: 20 and 1 for each of its values, 70 at MAX_FIELDS (50).
  const SET_ITEM = { read: 70, written: 6 };
  const ADD_FIELD = { read: 40, written: 6 };
  // 2 of them the mark that the directory is behind, set and cleared (projects-ops.ts tell).
  const ADD_DRAFT = { read: 30, written: 17 };
  const SAVE_VIEW = { read: 20, written: 8 };
  // §4 prices a batch add as a fixed part (standing, rate charge, the ids taken once, which are
  // already items) and each item's own.
  const BATCH = { read: 40, written: 8, perItem: { read: 20, written: 8 } };
  // §4 prices a draft added, and a view saved, through MCP whole: the act and the 7 rows every Project
  // act pays besides (the person's standing at the Tenant, the rate charge), at most 40 read.
  const MCP_WHOLE = 40;
  // A use can find the objects it reaches asleep, and each reads itself in once. Counted by statement
  // (GitHub, 2026-12-23: rows-actions.ts with ROWS_DETAIL=1, warm and with ASLEEP=1), beside the warm figure:
  const WAKE = {
    // Its fields (26 by the end of this list, whose own actions add some), the 5 options of Status and Priority,
    // three views, the schema's version, whether it's deleted, and its deleted fields (none: 1). Stops at
    // MAX_FIELDS, MAX_OPTIONS, MAX_VIEWS and MAX_DELETED_FIELDS (rows.json grows, ProjectDomain GET /).
    project: 37,
    // Fixed: the schema's version, what its waking takes up again (search's backfill, refused events, its queue
    // twice), its account, and its plan with the limits before and after following it (githost#739).
    tenant: 9,
    // Fixed: an MCP call's token is verified again after a pause (5), and its rate charge reads 4 more than
    // warm. A REST call does both in one, 6 more.
    account: 9,
  };
  // The three asleep, paid once: a view's PATCH read 24 warm and 76 so (REST: 37, 9 and 6).
  const COLD = WAKE.project + WAKE.tenant + WAKE.account;
  // Grown through GraphQL, several mutations a document: MCP's own rate limit stops a person adding
  // hundreds of items one call at a time, and a document's subrequests are bounded, so MUTATIONS a
  // document.
  let grown = 0;
  let options: { id: string; name: string }[] | undefined;
  const grow = async (n: number): Promise<void> => {
    options ??= (await gql(
      `{node(id:"${priority}"){... on ProjectV2SingleSelectField{options{id name}}}}`,
      "node",
      "options",
    )) as { id: string; name: string }[];
    const first = grown + 1;
    grown += n;
    const steps = Array.from({ length: n }, (_, k) => first + k);
    const added = new Map<number, string>();
    for (const part of chunks(steps, MUTATIONS)) {
      const data = await gql(
        `mutation{${part.map((g) => `a${String(g)}:addProjectV2DraftIssue(input:{projectId:"${projectId}",title:"Grown ${String(g)}"}){projectItem{id}}`).join(" ")}}`,
      );
      for (const g of part)
        added.set(g, String(field(data, `a${String(g)}`, "projectItem", "id")));
    }
    const set = (g: number, f: "p" | "n" | "d", value: string): string =>
      `${f}${String(g)}:updateProjectV2ItemFieldValue(input:{projectId:"${projectId}",itemId:"${String(added.get(g))}",fieldId:"${f === "p" ? priority : f === "n" ? points : due}",value:{${value}}}){projectV2Item{id}}`;
    const sets = steps.flatMap((g) => [
      set(g, "p", `singleSelectOptionId:"${String(options?.[g % 2]?.id)}"`),
      set(g, "n", `number:${String(g % 13)}`),
      set(g, "d", `date:"2027-0${String(1 + (g % 9))}-1${String(g % 10)}"`),
    ]);
    for (const part of chunks(sets, MUTATIONS))
      await gql(`mutation{${part.join(" ")}}`);
  };
  const actions: readonly Action[] = [
    {
      name: "projects: MCP projects, a person's",
      rows: LIST,
      act: async () => {
        const listed = await tool(me, "projects", { owner: me.name });
        // The person's own private Project shows to them (their Tenant says they're its owner).
        const shown = field(listed, "projects");
        if (!Array.isArray(shown) || shown.length === 0)
          throw new Error("projects: " + JSON.stringify(listed));
        return listed;
      },
    },
    {
      name: "projects: MCP project_view, a filtered view's first page",
      // A page of the items looked at, MCP's 30, each with its values: by the last round a draft
      // has four, so about 150 rows, whatever the Project holds (156 for the Project's use, 170
      // whole, GitHub, 2026-12-21); what matches is cut from those. What it cost and a fifth, with
      // §4's list figure as its design. It grows only with the page and the values an item has.
      rows: { read: 160, written: 0 },
      design: LIST,
      act: () => tool(me, "project_view", { ...at, view: 3 }),
    },
    {
      name: "projects: MCP project_view, a sorted view's first page",
      rows: LIST,
      // Not the rule, and chosen: a sorted view reads every open item on its first read after the
      // Project wakes (the copy, projects-sql.ts selectLiveItems; rows.json's grows says so of the
      // route, which holds it to its own ceiling). A stored order would write more than this reads
      // (githost#715), so it's priced apart from the action's whole.
      apart: (key: string) =>
        key === "ProjectDomain GET /views/:viewNumber(\\d+)/items",
      act: () => tool(me, "project_view", { ...at, view: 2 }),
    },
    {
      name: "projects: MCP project_set_item, Priority and Points by name",
      rows: SET_ITEM,
      act: () => {
        estimate++;
        return tool(me, "project_set_item", {
          ...at,
          item,
          values: { Priority: "P0", Points: estimate },
        });
      },
    },
    {
      name: "projects: MCP project_set_item, archived, then brought back",
      // The item's place leaves each board's columns and comes back: a row and its count for each
      // select field, each way (Project migration 0017). And its logged changes leave the burn-up's
      // counts and come back: a row a level of removed_tree each way, 11 levels (migration 0026, #483).
      rows: { read: 2 * SET_ITEM.read, written: 23 + 2 * 11 },
      design: { read: 2 * SET_ITEM.read, written: 16 },
      act: async () => {
        await tool(me, "project_set_item", { ...at, item, archived: true });
        return tool(me, "project_set_item", { ...at, item, archived: false });
      },
    },
    {
      name: "projects: MCP project_archived, a page",
      rows: LIST,
      act: () => tool(me, "project_archived", { ...at }),
    },
    {
      name: "projects: REST items, q=is:archived",
      rows: LIST,
      act: () => rest("GET", items + "?q=is:archived", me.token),
    },
    {
      name: "projects: MCP project_add_item, three of a repository's issues at once",
      // 122 and 44 measured with each item's history and open values kept (projects 0017 and 0018);
      // and 6 read for the mark that the directory is behind (migration 0034), as a draft's below.
      rows: { read: 152, written: 53 },
      design: {
        read: BATCH.read + 3 * BATCH.perItem.read,
        written: BATCH.written + 3 * BATCH.perItem.written,
      },
      act: () =>
        tool(me, "project_add_item", {
          ...at,
          repo: `${me.name}/${repo}`,
          issues: pool.splice(0, 3),
        }),
    },
    {
      name: "projects: MCP project_add_field, a date",
      rows: ADD_FIELD,
      act: () => {
        dateFields++;
        return tool(me, "project_add_field", {
          ...at,
          name: `Date ${String(dateFields)}`,
          type: "date",
        });
      },
    },
    {
      name: "projects: MCP project_change_field, the date just added renamed",
      // The fields read for the name, and the write, which reads the field and frames the answer.
      rows: { read: 2 * ADD_FIELD.read, written: ADD_FIELD.written },
      // The act can run more than once a round, so each run renames it back and forth.
      act: () => {
        const names = [
          `Date ${String(dateFields)}`,
          `Due ${String(dateFields)}`,
        ];
        const [from, to] = renamed === dateFields ? names.reverse() : names;
        renamed = renamed === dateFields ? 0 : dateFields;
        return tool(me, "project_change_field", {
          ...at,
          field: from,
          new_name: to,
        });
      },
    },
    {
      name: "projects: MCP project_save_view (group, sort, sums, moved first)",
      // 38 read alone, and 47 in a run where the Account checks the caller's token again (verify/front, 4 R) and
      // the Tenant is asked twice, each asking whether an agent is inside its organization (#734).
      rows: { read: MCP_WHOLE + 8, written: SAVE_VIEW.written },
      act: () =>
        tool(me, "project_save_view", {
          ...at,
          view: 1,
          group_by: "Priority",
          sort: [{ field: "Points", direction: "desc" }],
          sums: { fields: ["Points"], count: true },
          after: 0,
        }),
    },
    {
      name: "projects: MCP project_add_item, a draft",
      // 42 read measured with its history and open values kept (projects 0017 and 0018); and the
      // burn-up log's last row and the one it writes (migration 0026, #483), 54 measured with them.
      // The mark that the directory is behind reads 6 more (migration 0034): 4 to set it, 1 to clear
      // it and 1 when the alarm is set. Counted by statement in the Project: 50 awake, 82 asleep.
      rows: { read: 62, written: ADD_DRAFT.written },
      design: { read: MCP_WHOLE, written: ADD_DRAFT.written },
      act: () => tool(me, "project_add_item", { ...at, title: "Another" }),
    },
    {
      name: "projects: updateProjectV2View, a view saved whole",
      // §4's figure, and the Account's check of the caller's token (verify/front, 4 R) in a run where
      // its cache has lapsed: counted by cause now, where the cheapest of three left it out.
      rows: { read: SAVE_VIEW.read + 5, written: SAVE_VIEW.written },
      act: () => {
        flip = !flip;
        return gql(
          `mutation{updateProjectV2View(input:{viewId:"${board}",filter:"${flip ? "is:open" : "is:issue"}",configuration:{groupByFieldIds:["${priority}"],sortByFields:[{fieldId:"${points}",direction:DESC}],sliceByFieldId:"${priority}",fieldSums:{fieldIds:["${points}"],count:true},roadmap:{zoom:QUARTER,targetFieldId:"${due}"}}}){projectV2View{${VIEW_READ}}}}`,
        );
      },
    },
    {
      name: "projects: updateProjectV2ViewPosition, then the views' order",
      rows: {
        read: SAVE_VIEW.read + LIST.read,
        written: SAVE_VIEW.written,
      },
      act: async () => {
        await gql(
          `mutation{updateProjectV2ViewPosition(input:{projectId:"${projectId}",viewId:"${board}"}){projectV2View{name}}}`,
        );
        return gql(
          `{node(id:"${projectId}"){... on ProjectV2{views(first:10){nodes{name}}}}}`,
        );
      },
    },
    {
      // Deleted at the end, so the next run posts the Project's first again.
      name: "projects: a status update posted and changed by MCP, read there and by GraphQL, then deleted",
      // 106 read and 7 written measured, plus a fifth: each of its five calls asks who's calling. And the
      // mark that the directory is behind, set and cleared by each of its three changes: 18 read, 6 written.
      rows: { read: 146, written: 15 },
      act: async () => {
        const posted = await tool(me, "project_save_status_update", {
          ...at,
          status: "AT_RISK",
          target: "2027-01-15",
          body: "The ferry slip is **late**.",
        });
        const update = field(posted, "update", "update");
        await tool(me, "project_save_status_update", {
          ...at,
          update,
          status: "ON_TRACK",
        });
        const listed = await tool(me, "project_status_updates", at);
        const read = await gql(
          `{node(id:"${projectId}"){... on ProjectV2{statusUpdates(first:5){totalCount nodes{id status targetDate body}}}}}`,
          "node",
          "statusUpdates",
        );
        const [first] = list(field(read, "nodes"));
        const said = [
          field(listed, "total"),
          field(read, "totalCount"),
          field(first, "status"),
          field(first, "targetDate"),
          field(first, "body"),
        ].join("|");
        if (said !== "1|1|ON_TRACK|2027-01-15|The ferry slip is **late**.")
          throw new Error("status update: " + said);
        const id = String(field(first, "id"));
        const gone = await gql(
          `mutation{deleteProjectV2StatusUpdate(input:{statusUpdateId:"${id}"}){deletedStatusUpdateId}}`,
          "deleteProjectV2StatusUpdate",
          "deletedStatusUpdateId",
        );
        if (gone !== id) throw new Error("not deleted: " + String(gone));
        return read;
      },
    },
    {
      name: "projects: REST GET views",
      rows: LIST,
      act: () => rest("GET", views, me.token),
    },
    {
      name: "projects: REST PATCH a view (slice cleared, moved after view 1)",
      rows: { read: 27, written: 8 },
      design: SAVE_VIEW,
      act: () =>
        rest("PATCH", views + "/2", me.token, { slice_by: null, after: 1 }),
    },
    {
      name: "projects: repository.projectsV2",
      rows: LIST,
      act: () =>
        gql(
          `{repository(owner:"${me.name}",name:"${repo}"){projectsV2(first:10){totalCount nodes{number title}}}}`,
        ),
    },
    paste,
  ].map((a) =>
    a.rows === undefined
      ? a
      : { ...a, rows: { ...a.rows, read: a.rows.read + COLD } },
  );
  return { actions, grow };
}

/** How many cells the paste sets: the most one takes (the Repo's MAX_PASTE). */
const PASTED = 50;

/**
 * A Status pasted over as many issues as one paste takes, each closed by it, then its Undo, which
 * reopens them: both through the table's own form, so the issues are as they were for the next run.
 * A Project of its own, so its issues don't grow what the other actions read.
 */
async function pasteAction({
  base,
  session,
  me,
  repo,
  rest,
  gql,
}: Omit<Access, "tool"> & {
  readonly gql: (query: string, ...path: string[]) => Promise<unknown>;
}): Promise<Action> {
  const owner = String(await gql("{viewer{id}}", "viewer", "id"));
  const number = Number(
    await gql(
      `mutation{createProjectV2(input:{ownerId:"${owner}",title:"Pasted"}){projectV2{number}}}`,
      "createProjectV2",
      "projectV2",
      "number",
    ),
  );
  const at = `/api/v3/users/${me.name}/projectsV2/${String(number)}`;
  const status = list(await rest("GET", at + "/fields", me.token)).find(
    (f) => field(f, "name") === "Status",
  );
  const option = (name: string): string =>
    String(
      field(
        list(field(status, "options")).find(
          (o) => field(o, "name", "raw") === name,
        ),
        "id",
      ),
    );
  const [todo, done] = [option("Todo"), option("Done")];
  const items: string[] = [];
  for (let i = 0; i < PASTED; i++) {
    const issue = await rest(
      "POST",
      `/api/v3/repos/${me.name}/${repo}/issues`,
      me.token,
      { title: `To paste ${String(i + 1)}` },
    );
    const added = await rest("POST", at + "/items", me.token, {
      type: "Issue",
      id: field(issue, "id"),
    });
    const id = String(field(added, "id"));
    await rest("PATCH", `${at}/items/${id}`, me.token, {
      fields: [{ id: field(status, "id"), value: todo }],
    });
    items.push(id);
  }
  /** Post the table's form; what the page then says, with the Undo it offers. */
  const post = async (
    pairs: readonly (readonly [string, string])[],
  ): Promise<NonNullable<ReturnType<typeof outcomeOf>>> => {
    const answer = await fetch(
      `${base}/users/${me.name}/projects/${String(number)}/views/1`,
      {
        method: "POST",
        redirect: "manual",
        headers: { cookie: `githost_session=${session}`, origin: base },
        body: new URLSearchParams(
          pairs.map(([k, v]): [string, string] => [k, v]),
        ),
      },
    );
    const to = answer.headers.get("location");
    const said =
      to === null ? undefined : outcomeOf(new URL(to, base).searchParams);
    if (said === undefined)
      throw new Error(
        `paste: ${String(answer.status)} ${(await answer.text()).slice(0, 300)}`,
      );
    return said;
  };
  // "Auto-close issue", the last of GitHub's five workflows, is off until someone turns it on.
  const on = await fetch(
    `${base}/users/${me.name}/projects/${String(number)}/workflows`,
    {
      method: "POST",
      redirect: "manual",
      headers: { cookie: `githost_session=${session}`, origin: base },
      body: new URLSearchParams({ workflow: "5", enabled: "on", option: done }),
    },
  );
  if (!(on.headers.get("location") ?? "").includes("done="))
    throw new Error(
      `auto-close: ${String(on.status)} ${String(on.headers.get("location"))}`,
    );
  return {
    name: `projects: a table's paste of Done over ${String(PASTED)} issues, closing them, then its Undo`,
    // 14,494 read and 3,577 written, plus a fifth: what the issues' Repo writes as each closes and
    // reopens is most of it. The watchers' Inboxes hear about 200 events, and each forgets two seen
    // over a week ago as it remembers its own (threads-sql.ts seenAdd): 400 more read. Of 17,850 read
    // in rows.test.ts, which waits for the queue: 2,640 are the Project told of each issue by itself
    // (project-items/facts, 53 of them at 50 rows), 100 the Inboxes the Repo notes it writes to
    // (told-sql.ts), a row an event, and 100 the organization's webhooks, a row an event.
    rows: { read: 18_400, written: 4_300 },
    act: async () => {
      const set = await post([
        ["op", "paste"],
        ["field", String(field(status, "id"))],
        ...items.flatMap((id): [string, string][] => [
          ["cell", id],
          ["raw", done],
          ["was", todo],
        ]),
      ]);
      if (!set.said.includes(`closed ${String(PASTED)} issues`))
        throw new Error("paste: " + set.said);
      const undo = set.pasted;
      if (undo === undefined) throw new Error("paste, no Undo: " + set.said);
      const back = await post([
        ["op", "paste"],
        ["undo", "1"],
        ["field", String(undo.fieldId)],
        ...undo.sets.flatMap((x): [string, string][] => [
          ["cell", String(x.item)],
          ["raw", x.raw ?? ""],
          ["was", x.was ?? ""],
          ["reopen", x.reopen === null ? "" : String(x.reopen)],
        ]),
      ]);
      if (!back.said.includes(`reopened ${String(PASTED)} issues`))
        throw new Error("paste's Undo: " + back.said);
      return [set.said, back.said];
    },
  };
}

/** An answer that's a list, or a throw saying what came instead. */
function list(v: unknown): readonly unknown[] {
  if (!Array.isArray(v))
    throw new Error("not a list: " + JSON.stringify(v).slice(0, 300));
  return v;
}
