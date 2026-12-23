// An issue filed from a template by someone who may not triage (githost#711): the repository sets what
// the file on the default branch names, and only what's already here; the filer's own choices are dropped.
import { AGENT_IDS } from "@githost/directory/read";
import type { CodeAction, Granted } from "@githost/engine/contract";
import { describe, expect, it } from "vitest";
import * as IssuesFromTemplate from "../src/issues/issues-from-template.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as EventsSql from "../src/events/events-sql.ts";
import * as NotifyRecord from "../src/notify/notify-record.ts";
import type * as Notify from "../src/notify/notify.ts";
import { FOLDER } from "../src/issues/issues-templates.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import { actOf } from "./fixtures/acts.ts";
import {
  acting,
  OTHER,
  OWNER,
  PERSON,
  queued,
  T0,
  withCollab,
} from "./fixtures/collab-world.ts";
import { noEngine } from "./fixtures/engine-fake.ts";

/** An agent by its id's range: only one of those is ever started. */
const AGENT = AGENT_IDS + 7;

const FILES: Readonly<Record<string, string>> = {
  "bug.md":
    "---\nname: Bug report\nabout: Something broke\nlabels: bug, nowhere\nassignees: Mara, stranger, gone\n---\nWhat happened?\n",
  "long.md": `---\nname: ${"x".repeat(98)}🙂 and on\nabout: Long\nlabels: bug\n---\n`,
  "damage.yml":
    "name: Damage\ndescription: Broken\nlabels: [dock]\nbody:\n  - type: input\n    attributes:\n      label: Where\n",
};

/** `access` over an engine holding FILES, where mara (PERSON) may be assigned and stranger (OTHER) may not. */
function world(
  access: Repo.ContextAccess,
  calls: string[],
): Repo.ContextAccess {
  const { ports } = access.context;
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
      const { paths = [] } = params as { paths?: string[] };
      calls.push(action + " " + paths.join(","));
      return Promise.resolve({
        ok: true,
        value: {
          files: paths.map((path) => {
            const text = FILES[path.slice(FOLDER.length + 1)];
            return text === undefined
              ? { path, oid: null }
              : { path, oid: "e".repeat(40), text };
          }),
        },
      } as Engine.Answer<T>);
    },
  };
  access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [
        {
          name: "refs/heads/main",
          old: "0".repeat(40),
          new: "a".repeat(40),
        },
      ],
      { act: actOf(OWNER), reason: "push", session: null },
      T0,
      true,
    ),
  );
  for (const name of ["bug", "dock", "secret"])
    IssuesSql.insertLabel(
      access.context.sql,
      access.context.entity.repoId,
      { name, color: "ededed", description: null },
      T0,
    );
  return {
    ...access,
    context: {
      ...access.context,
      ports: {
        ...ports,
        engine,
        directory: {
          ...ports.directory,
          ids: (logins) => {
            calls.push("ids " + logins.join(","));
            return Promise.resolve(
              new Map([
                ["mara", PERSON],
                ["stranger", OTHER],
              ]),
            );
          },
        },
        tenant: {
          ...ports.tenant,
          roles: (_t, ask) => {
            calls.push("roles " + ask.accounts.join(","));
            return Promise.resolve({
              roles: [
                {
                  repoId: access.context.entity.repoId,
                  accountId: PERSON,
                  role: "write",
                },
              ],
            } as Awaited<ReturnType<typeof ports.tenant.roles>>);
          },
        },
      },
    },
  };
}

/** Open an issue as OTHER with `role`, naming `template` and choosing the label "secret". */
async function filed(
  template: string,
  role: "read" | "triage",
): Promise<{
  readonly labels: readonly string[];
  readonly assignees: readonly number[];
  readonly events: readonly unknown[];
  readonly calls: readonly string[];
}> {
  const calls: string[] = [];
  return withCollab(async (plain) => {
    const access = world(plain, calls);
    const who = acting(OTHER, role);
    const from = await IssuesFromTemplate.fromTemplate(
      access,
      template,
      OTHER,
      T0,
    );
    const issue = IssuesOps.openIssue(
      access,
      who,
      {
        create: { title: "It broke", labels: ["secret"], template },
        mentions: [],
        from,
      },
      T0,
    );
    const events = access.context.sql
      .exec<{ actor: number | null; data: string }>(
        "SELECT actor_id AS actor, data FROM issue_events WHERE number = ? ORDER BY event_id",
        issue.number,
      )
      .toArray()
      .map((e) => ({ actor: e.actor, ...(JSON.parse(e.data) as object) }));
    return {
      labels: issue.labels.map((l) => l.name),
      assignees: [...issue.assignees],
      events,
      calls,
    };
  });
}

describe("what New issue says a template sets", () => {
  const said = async (labels: string[], assignees: string[]) =>
    withCollab((access) =>
      IssuesFromTemplate.setsOf(
        world(access, []),
        {
          file: "bug.md",
          name: "Bug report",
          about: "Something broke",
          title: "",
          labels,
          assignees,
          type: null,
          projects: [],
          body: "",
          form: null,
        },
        T0,
      ),
    );

  it("is only what's here: a label there is, and who can be assigned", async () => {
    expect(
      await said(["bug", "nowhere"], ["Mara", "stranger", "gone"]),
    ).toEqual({ labels: ["bug"], assignees: ["Mara"], type: null });
  });

  it("is nobody when none of them can be assigned", async () => {
    expect(await said([], ["stranger", "gone"])).toEqual({
      labels: [],
      assignees: [],
      type: null,
    });
  });
});

describe("an issue filed from a template", () => {
  it("by a reader, gets what the file names and is here, and nothing the reader chose", async () => {
    const out = await filed("bug.md", "read");
    expect(out.labels).toEqual(["bug"]);
    expect(out.assignees).toEqual([PERSON]);
    // Nobody's act: the timeline names the template.
    expect(out.events).toEqual([
      {
        actor: null,
        event: "labeled",
        label: { name: "bug", color: "ededed" },
        template: "Bug report",
      },
      {
        actor: null,
        event: "assigned",
        assignee: PERSON,
        template: "Bug report",
      },
    ]);
    expect(out.calls).toEqual([
      "blobs " + FOLDER + "/bug.md",
      "ids Mara,stranger,gone",
      "roles " + String(PERSON) + "," + String(OTHER),
    ]);
  });

  it("reads a YAML form's too", async () => {
    expect((await filed("damage.yml", "read")).labels).toEqual(["dock"]);
  });

  it("goes by a name of at most 100 characters in what it causes", async () => {
    expect((await filed("long.md", "read")).events).toEqual([
      expect.objectContaining({ template: "x".repeat(98) + "…" }),
    ]);
  });

  it("by someone who may triage, gets only their own choices", async () => {
    const out = await filed("bug.md", "triage");
    expect(out.labels).toEqual(["secret"]);
    expect(out.assignees).toEqual([]);
  });

  it("is a plain issue for a name that's no template, asking the engine only for one in the folder", async () => {
    for (const [name, asked] of [
      ["missing.md", 1],
      ["../../README.md", 0],
      ["sub/bug.md", 0],
      ["config.yml", 0],
      ["notes.txt", 0],
      ["", 0],
    ] as const) {
      const out = await filed(name, "read");
      expect(out.labels, name).toEqual([]);
      expect(out.assignees, name).toEqual([]);
      expect(out.calls, name).toHaveLength(asked);
    }
  });

  it("only sends an agent it assigns word of it, as the filer's act, and starts nothing", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      IssuesOps.openIssue(
        access,
        acting(OTHER, "read"),
        {
          create: { title: "It broke" },
          mentions: [],
          from: {
            name: "Bug report",
            labels: [],
            assignees: [AGENT],
            type: null,
          },
        },
        T0,
      );
      const event = EventsSql.selectAfter(sql, 0, 100).find(
        (e) => e.type === "issues.assigned",
      );
      if (event === undefined) throw new Error("no assignment recorded");
      const told: Notify.DeliveryItem["delivery"][] = [];
      NotifyRecord.record(access.context, event, {
        put: (dest, item) => {
          if (
            item.type === "inbox/delivery" &&
            dest === "inbox:" + String(AGENT)
          )
            told.push(item.delivery);
        },
      });
      return {
        actor: event.actor?.accountId,
        payload: event.payload,
        told: told.map((d) => ({
          reach: d.reach,
          reason: d.reason,
          actor: d.actor,
        })),
        starts: queued(access).filter((q) => q.type === "issues/assign-start")
          .length,
      };
    });
    expect(out.actor).toBe(OTHER);
    expect(out.payload).toMatchObject({
      template: "Bug report",
      reach: { "*": "send" },
    });
    expect(out.told).toEqual([
      {
        reach: "send",
        reason: "assign",
        // The Inbox says the template assigned it, on an issue they filed.
        actor: {
          accountId: OTHER,
          kind: "User",
          ownerId: null,
          template: "Bug report",
        },
      },
    ]);
    expect(out.starts).toBe(0);
  });

  it("starts an agent a writer leaves assigned when they open it, and not one somebody with triage does", async () => {
    const starts = async (role: "write" | "triage"): Promise<number> =>
      withCollab((access) => {
        IssuesOps.openIssue(
          access,
          // Signed in, so on a credential that could start it by hand.
          { ...acting(PERSON, role), full: true },
          {
            create: { title: "It broke", assignees: [AGENT] },
            mentions: [],
          },
          T0,
        );
        return queued(access).filter((q) => q.type === "issues/assign-start")
          .length;
      });
    expect(await starts("write")).toBe(1);
    expect(await starts("triage")).toBe(0);
  });

  it("writes a fixed number of rows for each label and assignee", async () => {
    const rows = await withCollab((access) => {
      const { sql } = access.context;
      const labels = Array.from({ length: 10 }, (_, i) =>
        IssuesSql.insertLabel(
          sql,
          access.context.entity.repoId,
          { name: "label " + String(i), color: "ededed", description: null },
          T0,
        ),
      );
      const cursors: {
        readonly rowsRead: number;
        readonly rowsWritten: number;
      }[] = [];
      const metered = new Proxy(sql, {
        get(target, key) {
          if (key !== "exec") return Reflect.get(target, key) as unknown;
          return (query: string, ...bindings: unknown[]) => {
            const cursor = target.exec(query, ...bindings);
            cursors.push(cursor);
            return cursor;
          };
        },
      });
      IssuesOps.openIssue(
        { ...access, context: { ...access.context, sql: metered } },
        acting(OTHER, "read"),
        {
          create: { title: "It broke" },
          mentions: [],
          from: {
            name: "Bug report",
            labels,
            assignees: [PERSON, AGENT, OWNER],
            type: null,
          },
        },
        T0,
      );
      return {
        read: cursors.reduce((n, c) => n + c.rowsRead, 0),
        written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
      };
    });
    // Measured 2026-12-21: 841 read and 133 written; with neither, 46 and 21 (issues-routes.ts `each`).
    expect(rows.written).toBeLessThanOrEqual(21 + 19 + 13 * 9);
    expect(rows.read).toBeLessThanOrEqual(1_000);
  });
});
