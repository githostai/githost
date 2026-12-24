// What an issue template sets on an issue filed from it by someone who may not triage (githost#711), as
// GitHub does: a stranger's report still lands labeled, and with whoever looks after such reports.
//
// The file is read at the default branch's tip, never taken from the filer, so what it sets is what
// whoever can write there chose. Only what's already here is set: a label or a type it names that
// doesn't exist, and a person who couldn't be assigned here, are left out without a word. A name that's
// no template gives nothing, and says nothing of what the repository holds.
//
// Subrequests: the file (1), its assignees' ids (1), whether they may be assigned (1), and the
// organization's types where they're not held (1).
import { failureLine } from "@githost/lib/failure-line";
import type { CodeActions } from "@githost/engine/contract";
import { codeGrant } from "../code/code-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as IssuesSql from "./issues-sql.ts";
import * as IssuesTemplates from "./issues-templates.ts";
import * as IssuesTypes from "./issues-types.ts";
import type * as Issues from "./issues.ts";

/** Longest name a template goes by in the events it causes, which reach people's Inboxes and phones. */
const NAME_MAX = 100;

/** A template's name, cut to NAME_MAX and never through a character. */
const shortened = (name: string): string =>
  name.length <= NAME_MAX
    ? name
    : name
        .slice(0, NAME_MAX - 1)
        .replace(/[\uD800-\uDBFF]$/, "")
        .trimEnd() + "…";

/** The template `file` names, read by itself; undefined for anything that isn't one. */
async function read(
  context: Repo.Context,
  file: string,
  forId: number,
): Promise<Issues.Template | undefined> {
  if (
    file.length > 255 ||
    file.includes("/") ||
    !IssuesTemplates.isTemplate(file)
  )
    return undefined;
  const commit = RefsSql.select(
    context.sql,
    "refs/heads/" + context.entity.defaultBranch,
  )?.oid;
  if (commit === undefined) return undefined;
  const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
    await codeGrant(context, forId),
    "blobs",
    { commit, paths: [IssuesTemplates.FOLDER + "/" + file] },
  );
  if (!r.ok) throw new Error("the engine's blobs answered " + r.message);
  const held = r.value.files[0];
  if (held === undefined || held.oid === null) return undefined;
  const t = IssuesTemplates.templateOf(file, {
    text: held.text ?? null,
    oid: held.oid,
  });
  return "why" in t ? undefined : t;
}

/** Somebody a template assigns, by the login it writes. */
interface Named {
  readonly login: string;
  readonly id: Repo.AccountId;
}

/** Those of `logins` who may be assigned here, in the template's order. */
async function assignable(
  context: Repo.Context,
  logins: readonly string[],
): Promise<Named[]> {
  if (logins.length === 0) return [];
  const { entity, ports } = context;
  const ids = await ports.directory.ids(logins);
  const named = new Map<Repo.AccountId, Named>();
  for (const login of logins) {
    const id = ids.get(login.toLowerCase());
    if (id !== undefined && !named.has(id)) named.set(id, { login, id });
  }
  if (named.size === 0) return [];
  const answer = await ports.tenant.roles(entity.tenantId, {
    repos: [entity.repoId],
    accounts: [...named.keys()],
    assignable: true,
  });
  const ok = new Set(answer.roles.map((r) => r.accountId));
  return [...named.values()].filter((n) => ok.has(n.id));
}

/** What of the template `t` is here to be set. */
async function resolved(
  access: Repo.ContextAccess,
  t: Issues.Template,
  now: number,
): Promise<{
  readonly labels: readonly Issues.LabelVal[];
  readonly assignees: readonly Named[];
  readonly type: Issues.TypeVal | null;
}> {
  const { context } = access;
  const assignees = await assignable(context, t.assignees);
  await IssuesTypes.typesFor(access, t.type, now);
  const type =
    t.type === null ? undefined : IssuesSql.selectHeldType(context.sql, t.type);
  const labels = new Map(
    t.labels.flatMap((name): [number, Issues.LabelVal][] => {
      const l = IssuesSql.selectLabelByName(
        context.sql,
        context.entity.repoId,
        name,
      );
      return l === undefined ? [] : [[l.labelId, l]];
    }),
  );
  return {
    labels: [...labels.values()],
    assignees,
    type: type?.isEnabled === true ? type : null,
  };
}

/**
 * What New issue may say the template `t` sets here: nothing it names that would be left out. Undefined
 * where that can't be told just now, so the page says what the file asks for.
 */
async function setsOf(
  access: Repo.ContextAccess,
  t: Issues.Template,
  now: number,
): Promise<Issues.TemplateSets | undefined> {
  try {
    const r = await resolved(access, t, now);
    return {
      labels: r.labels.map((l) => l.name),
      assignees: r.assignees.map((a) => a.login),
      type: r.type?.name ?? null,
    };
  } catch (error) {
    failed(access, error);
    return undefined;
  }
}

const failed = (access: Repo.ContextAccess, error: unknown): void => {
  console.warn(
    failureLine(
      `issue template of r${String(access.context.entity.repoId)}`,
      error,
    ),
  );
};

/**
 * What the template `file` sets on an issue `forId` files; null for no such template. An issue is worth
 * more than its labels, so a read that fails leaves them off rather than refusing it.
 */
async function fromTemplate(
  access: Repo.ContextAccess,
  file: string,
  forId: number,
  now: number,
): Promise<Issues.FromTemplate | null> {
  const { context } = access;
  try {
    const t = await read(context, file, forId);
    if (t === undefined) return null;
    const r = await resolved(access, t, now);
    return {
      name: shortened(t.name),
      labels: r.labels,
      assignees: r.assignees.map((a) => a.id),
      type: r.type?.typeId ?? null,
    };
  } catch (error) {
    failed(access, error);
    return null;
  }
}

export { fromTemplate, setsOf };
