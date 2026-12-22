// An issue filed from a template by someone who may not triage (githost#711): the repository sets what
// the file on the default branch names, and only what's already here; the filer's own choices are dropped.
import type { CodeAction, Granted } from "@githost/engine/contract";
import { describe, expect, it } from "vitest";
import * as IssuesFromTemplate from "../src/issues/issues-from-template.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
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
  T0,
  withCollab,
} from "./fixtures/collab-world.ts";
import { noEngine } from "./fixtures/engine-fake.ts";

const FILES: Readonly<Record<string, string>> = {
  "bug.md":
    "---\nname: Bug report\nabout: Something broke\nlabels: bug, nowhere\nassignees: Mara, stranger, gone\n---\nWhat happened?\n",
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
});
