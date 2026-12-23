// A repository's issue templates (GET /issues/templates) over real DO SQL, with a scripted engine:
// what its New issue page offers, read at the default branch's tip in two engine calls.
import { actOf } from "./fixtures/acts.ts";
import type { CodeAction, Granted } from "@githost/engine/contract";
import { describe, expect, it } from "vitest";
import * as IssuesTemplates from "../src/issues/issues-templates.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { T0, withCollab } from "./fixtures/collab-world.ts";

const ZERO = "0".repeat(40);
const A = "a".repeat(40);

/** An engine holding `files` (path → text; null: there, but not text), recording each call. */
function holding(
  access: Repo.ContextAccess,
  files: Readonly<Record<string, string | null>>,
  calls: string[],
): Repo.ContextAccess {
  const folder = IssuesTemplates.FOLDER + "/";
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
      calls.push(action);
      const p = params as { paths?: string[] };
      const inFolder = Object.keys(files).filter((f) => f.startsWith(folder));
      const answer =
        action === "tree"
          ? inFolder.length === 0
            ? { ok: false, status: 404, message: "directory not found" }
            : {
                ok: true,
                value: {
                  entries: inFolder.map((path) => ({
                    name: path.slice(folder.length),
                    path,
                    type: "blob",
                  })),
                  truncated: false,
                },
              }
          : {
              ok: true,
              value: {
                files: (p.paths ?? []).map((path) =>
                  path in files
                    ? { path, oid: "e".repeat(40), text: files[path] ?? null }
                    : { path, oid: null },
                ),
              },
            };
      return Promise.resolve(answer as Engine.Answer<T>);
    },
  };
  return {
    ...access,
    context: { ...access.context, ports: { ...access.context.ports, engine } },
  };
}

function push(access: Repo.ContextAccess): void {
  access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name: "refs/heads/main", old: ZERO, new: A }],
      { act: actOf(1), reason: "push", session: null },
      T0,
      true,
    ),
  );
}

const T = ".github/ISSUE_TEMPLATE/";

describe("issue templates", () => {
  it("offers the folder's Markdown templates by file name, with config.yml's choices, in two engine calls", async () => {
    const calls: string[] = [];
    const out = await withCollab(async (access) => {
      const files = {
        [T + "bug.md"]:
          "---\nname: Bug report\nabout: Something broke\ntitle: '[bug] '\nlabels: bug, triage\nassignees:\n  - mara\ntype: Bug\n---\n## What happened\n",
        [T + "a-feature.md"]:
          "---\nname: Feature\nabout: An idea\nlabels: [enhancement]\n---\nWhat would it do?\n",
        [T + "no-front.md"]: "Just text\n",
        [T + "huge.md"]: null,
        [T + "form.yml"]: "name: Form\nbody: []\n",
        [T + "config.yml"]:
          "blank_issues_enabled: false\ncontact_links:\n  - name: Ask\n    url: https://example.com/ask\n    about: Questions go here\n  - name: Bad\n    url: javascript:alert(1)\n    about: no\n",
        "ISSUE_TEMPLATE.md": "The lone one\n",
      };
      const before = await IssuesTemplates.templates(
        holding(access, files, calls),
        null,
      );
      push(access);
      const after = await IssuesTemplates.templates(
        holding(access, files, calls),
        null,
      );
      return { before, after };
    });
    expect(out.before).toMatchObject({ commit: null, templates: [] });
    expect(out.after).toEqual({
      commit: A,
      templates: [
        {
          file: "a-feature.md",
          name: "Feature",
          about: "An idea",
          title: "",
          labels: ["enhancement"],
          assignees: [],
          type: null,
          projects: [],
          body: "What would it do?\n",
          form: null,
        },
        {
          file: "bug.md",
          name: "Bug report",
          about: "Something broke",
          title: "[bug] ",
          labels: ["bug", "triage"],
          assignees: ["mara"],
          type: "Bug",
          projects: [],
          body: "## What happened\n",
          form: null,
        },
      ],
      // The folder offers templates, so the lone file isn't read.
      single: null,
      blank: false,
      links: [
        {
          name: "Ask",
          url: "https://example.com/ask",
          about: "Questions go here",
        },
      ],
      wrong: [
        { file: "form.yml", why: "needs a name and a description" },
        { file: "huge.md", why: "isn't text githost can read" },
        {
          file: "no-front.md",
          why: "needs a name and an about in its front matter",
        },
      ],
      more: false,
    });
    // Nothing before a commit; then the folder, and one read of every file it uses.
    expect(calls).toEqual(["tree", "blobs"]);
  });

  it("uses a lone ISSUE_TEMPLATE.md where there's no folder, and offers a blank issue", async () => {
    const calls: string[] = [];
    const out = await withCollab(async (access) => {
      push(access);
      return IssuesTemplates.templates(
        holding(access, { ".github/ISSUE_TEMPLATE.md": "Steps:\n" }, calls),
        null,
      );
    });
    expect(out).toMatchObject({
      templates: [],
      single: { file: ".github/ISSUE_TEMPLATE.md", body: "Steps:\n" },
      blank: true,
      links: [],
    });
    expect(calls).toEqual(["tree", "blobs"]);
  });

  it("says a config.yml that doesn't parse is left out, and still offers a blank issue", () => {
    const out = IssuesTemplates.templatesOf(
      A,
      ["config.yml"],
      false,
      new Map([
        [
          T + "config.yml",
          { text: "blank_issues_enabled: [\n", oid: "e".repeat(40) },
        ],
      ]),
    );
    expect(out.blank).toBe(true);
    expect(out.wrong[0]).toMatchObject({ file: "config.yml" });
    expect(out.wrong[0]?.why).toMatch(/^doesn't parse/);
  });

  it("reads the Projects a form adds its issues to, as a list or a line, and only names of Projects", () => {
    const projects = (line: string): readonly string[] => {
      const t = IssuesTemplates.templateOf("light.yml", {
        oid: "e".repeat(40),
        text: `name: Light\ndescription: Out\n${line}body:\n  - type: input\n    attributes:\n      label: Which\n`,
      });
      return "why" in t ? [t.why] : t.projects;
    };
    expect(projects("")).toEqual([]);
    expect(projects('projects: ["harbor/1", "mara/12"]\n')).toEqual([
      "harbor/1",
      "mara/12",
    ]);
    expect(projects("projects: harbor/1, harbor/2\n")).toEqual([
      "harbor/1",
      "harbor/2",
    ]);
    expect(
      projects("projects: [harbor, harbor/0, harbor/x, a/b/1, harbor/3]\n"),
    ).toEqual(["harbor/3"]);
    expect(projects("projects: a/1, a/2, a/3, a/4, a/5, a/6\n")).toHaveLength(
      5,
    );
  });
});
