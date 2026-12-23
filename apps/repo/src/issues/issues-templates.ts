// A repository's issue templates, for its New issue page: the Markdown templates and YAML forms
// (issue-forms.ts) in `.github/ISSUE_TEMPLATE/`, that folder's config.yml (whether a blank issue is offered, and links in
// place of an issue), and the older lone ISSUE_TEMPLATE.md, all at the default branch's tip, read as
// GitHub reads them.
//
// Subrequests: the engine's tree of the folder (1) and one blobs read of every file it uses (1). Two,
// whatever the repository holds: the folder is looked through to TEMPLATES_LOOKED entries, and at most
// MAX_TEMPLATES templates are read.
import type { CodeActions } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { parse } from "yaml";
import { codeGrant } from "../code/code-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
// The engine's front matter, read as a role's file is: the same top-level keys and lists.
import { frontMatter } from "../starts/starts-text.ts";
import { formOf } from "./issue-forms.ts";
import * as Issues from "./issues.ts";

const FOLDER = ".github/ISSUE_TEMPLATE";
/** The folder's entries looked through: a folder of templates holds a few. */
const TEMPLATES_LOOKED = 200;
/** The templates read: the engine's one blobs read holds 100 paths, with room for config and the lone file. */
const MAX_TEMPLATES = 90;
/** Where GitHub looks for a lone template, in its order. */
const SINGLE = [
  ".github/ISSUE_TEMPLATE.md",
  ".github/issue_template.md",
  "ISSUE_TEMPLATE.md",
  "issue_template.md",
  "docs/ISSUE_TEMPLATE.md",
  "docs/issue_template.md",
] as const;
const CONFIGS = ["config.yml", "config.yaml"] as const;
/** Contact links a chooser shows. */
const MAX_LINKS = 20;
const TEXT_CHARS = 500;

const isForm = (f: string): boolean =>
  (f.endsWith(".yml") || f.endsWith(".yaml")) &&
  !(CONFIGS as readonly string[]).includes(f);

/** Whether the folder's file `f` is a template: a Markdown one, or a form. */
const isTemplate = (f: string): boolean =>
  f.toLowerCase().endsWith(".md") || isForm(f);

/** The templates among the folder's files, by name: those read, and whether there are more. */
function pickedOf(names: readonly string[]): {
  readonly files: readonly string[];
  readonly more: boolean;
} {
  const all = names
    .filter(isTemplate)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    files: all.slice(0, MAX_TEMPLATES),
    more: all.length > MAX_TEMPLATES,
  };
}

/** A Project as a form names it: its owner and its number. */
const PROJECT = /^[^\s/]+\/[1-9]\d{0,8}$/;

/** A file as it was read: its text, null where it can't be, and its blob. */
interface Held {
  readonly text: string | null;
  readonly oid: string;
}

/** A value as a list: `[a, b]`, `- a` items, or a comma-separated string. */
function listOf(v: unknown): string[] {
  const all: unknown[] =
    typeof v === "string" ? v.split(",") : Array.isArray(v) ? v : [];
  const texts = all.filter((x): x is string => typeof x === "string");
  return [...new Set(texts.map((x) => x.trim()).filter((x) => x !== ""))].slice(
    0,
    Issues.MAX_LABELS,
  );
}

function stringOf(v: string | readonly string[] | undefined): string {
  return typeof v === "string" ? v.trim() : "";
}

/** One template from its file, or why it isn't offered. Pure. */
function templateOf(
  file: string,
  held: Held | undefined,
): Issues.Template | { readonly file: string; readonly why: string } {
  const text = held?.text ?? null;
  if (held === undefined || text === null)
    return { file, why: "isn't text githost can read" };
  if (isForm(file)) {
    const form = formOf(text);
    if ("why" in form) return { file, why: form.why };
    return {
      file,
      name: form.name,
      about: form.about,
      title: form.title.slice(0, Issues.MAX_TITLE),
      labels: listOf(form.labels),
      assignees: listOf(form.assignees).slice(0, Issues.MAX_ASSIGNEES),
      type: form.type === "" ? null : form.type,
      projects: listOf(form.projects)
        .filter((p) => PROJECT.test(p))
        .slice(0, Issues.MAX_TEMPLATE_PROJECTS),
      body: "",
      form: { version: held.oid, fields: form.fields },
    };
  }
  const { front, body } = frontMatter(text);
  const name = stringOf(front.name);
  const about = stringOf(front.about);
  if (name === "" || about === "")
    return { file, why: "needs a name and an about in its front matter" };
  const type = stringOf(front.type);
  return {
    file,
    name,
    about,
    // Untrimmed: "[bug] " leaves its space for what's typed after it.
    title: (typeof front.title === "string" ? front.title : "").slice(
      0,
      Issues.MAX_TITLE,
    ),
    labels: listOf(front.labels),
    assignees: listOf(front.assignees).slice(0, Issues.MAX_ASSIGNEES),
    type: type === "" ? null : type,
    // GitHub reads `projects` in a form alone.
    projects: [],
    body: body.slice(0, Issues.MAX_BODY),
    form: null,
  };
}

const textOf = (v: unknown): string =>
  typeof v === "string" ? v.trim().slice(0, TEXT_CHARS) : "";

/** config.yml: whether a blank issue is offered, and its contact links, each with a name, a web address and an about. Pure. */
function configOf(
  text: string | null,
): Pick<Issues.Templates, "blank" | "links"> | { readonly why: string } {
  if (text === null) return { blank: true, links: [] };
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (error) {
    return {
      // The parser's first line: what and where. The excerpt under it is the file's own.
      why:
        "doesn't parse: " +
        (error instanceof Error ? (error.message.split("\n")[0] ?? "") : ""),
    };
  }
  if (doc === null || doc === undefined) return { blank: true, links: [] };
  if (typeof doc !== "object" || Array.isArray(doc))
    return { why: "isn't a map of settings" };
  const c = doc as { blank_issues_enabled?: unknown; contact_links?: unknown };
  const raw = Array.isArray(c.contact_links)
    ? (c.contact_links as unknown[])
    : [];
  const links = raw.flatMap((l): Issues.ContactLink[] => {
    if (typeof l !== "object" || l === null) return [];
    const o = l as { name?: unknown; url?: unknown; about?: unknown };
    const name = textOf(o.name);
    const url = textOf(o.url);
    const about = textOf(o.about);
    return name !== "" && /^https?:\/\//i.test(url)
      ? [{ name, url, about }]
      : [];
  });
  return {
    blank: c.blank_issues_enabled !== false,
    links: links.slice(0, MAX_LINKS),
  };
}

/**
 * What the folder's file names and the files' texts offer. `texts` holds each file read
 * that's there. Pure.
 */
function templatesOf(
  commit: string,
  names: readonly string[],
  more: boolean,
  texts: ReadonlyMap<string, Held>,
): Issues.Templates {
  const picked = pickedOf(names);
  const templates: Issues.Template[] = [];
  const wrong: { file: string; why: string }[] = [];
  for (const file of picked.files) {
    const t = templateOf(file, texts.get(FOLDER + "/" + file));
    if ("why" in t) wrong.push(t);
    else templates.push(t);
  }
  const configFile = CONFIGS.find((f) => names.includes(f));
  const config = configOf(
    configFile === undefined
      ? null
      : (texts.get(FOLDER + "/" + configFile)?.text ?? null),
  );
  if ("why" in config && configFile !== undefined)
    wrong.push({ file: configFile, why: config.why });
  const singleFile = SINGLE.find((p) => (texts.get(p)?.text ?? null) !== null);
  return {
    commit,
    templates,
    single:
      templates.length > 0 || singleFile === undefined
        ? null
        : {
            file: singleFile,
            body: (texts.get(singleFile)?.text ?? "").slice(0, Issues.MAX_BODY),
          },
    ...("why" in config ? { blank: true, links: [] } : config),
    wrong,
    more: more || picked.more,
  };
}

/** GET /issues/templates: the templates at the default branch's tip, for a reader who may read its files (`forId`). */
async function templates(
  access: Repo.ContextAccess,
  forId: number | null,
): Promise<Issues.Templates> {
  const { context } = access;
  const commit = RefsSql.select(
    context.sql,
    "refs/heads/" + context.entity.defaultBranch,
  )?.oid;
  const none: Issues.Templates = {
    commit: commit ?? null,
    templates: [],
    single: null,
    blank: true,
    links: [],
    wrong: [],
    more: false,
  };
  if (commit === undefined) return none;
  const grant = await codeGrant(context, forId);
  const tree = await context.ports.engine.code<
    Omit<CodeActions["tree"]["answer"], "ref">
  >(grant, "tree", { commit, path: FOLDER, limit: TEMPLATES_LOOKED });
  if (!tree.ok && tree.status !== 404)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "engine: " + tree.message,
    });
  const names = tree.ok
    ? tree.value.entries.flatMap((e) => (e.type === "blob" ? [e.name] : []))
    : [];
  const { files } = pickedOf(names);
  const paths = [
    ...files.map((f) => FOLDER + "/" + f),
    ...CONFIGS.filter((f) => names.includes(f)).map((f) => FOLDER + "/" + f),
    // The lone file matters only where the folder offers no template.
    ...(files.length === 0 ? SINGLE : []),
  ];
  if (paths.length === 0) return none;
  const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
    grant,
    "blobs",
    { commit, paths },
  );
  if (!r.ok)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "engine: " + r.message,
    });
  const texts = new Map(
    paths.flatMap((p, i): (readonly [string, Held])[] => {
      const f = r.value.files[i];
      return f === undefined || f.oid === null
        ? []
        : [[p, { text: f.text ?? null, oid: f.oid }]];
    }),
  );
  return templatesOf(commit, names, tree.ok && tree.value.truncated, texts);
}

export {
  configOf,
  isTemplate,
  templateOf,
  templates,
  templatesOf,
  FOLDER,
  MAX_TEMPLATES,
};
