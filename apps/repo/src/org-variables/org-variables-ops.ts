// An organization's Actions variables: what its owners keep, by GitHub's rules, and what a run reads.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { countItems } from "@githost/lib/row-meter-part";
import { secretName } from "@githost/lib/secret-names";
import type * as Codespaces from "../codespaces/codespaces.ts";
import * as OrgVariables from "./org-variables.ts";
import { MAX_SELECTED, MAX_VARIABLES } from "./org-variables-routes.ts";
import * as OrgVariablesSql from "./org-variables-sql.ts";

interface Context {
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
}

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};
const notFound = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "variable not found",
  });
};
const conflict = (message: string): never => {
  throw new HttpError({ status: 409, type: "conflict", message });
};

/** A variable's name as GitHub takes it, upper-cased (lib's one rule). */
function nameOf(raw: string | undefined): string {
  const named = secretName(raw, "variable");
  return "refused" in named ? invalid(named.refused) : named.name;
}

const bytesOf = (s: string): number => new TextEncoder().encode(s).length;

function checkSelected(count: number): void {
  if (count > MAX_SELECTED)
    invalid(
      "a variable is selected for at most " +
        String(MAX_SELECTED) +
        " repositories",
    );
}

/** The value, at most MAX_VARIABLE_BYTES. */
function checkedValue(value: string): string {
  if (bytesOf(value) > OrgVariables.MAX_VARIABLE_BYTES)
    invalid(
      "a variable is at most " +
        String(OrgVariables.MAX_VARIABLE_BYTES) +
        " bytes",
    );
  return value;
}

/** What a write's `selected` says, checked against the visibility the variable will have. */
function checkedSelection(
  visibility: Codespaces.Visibility,
  selected: readonly number[] | undefined,
): void {
  if (selected === undefined) return;
  if (visibility !== "selected")
    invalid("selected_repository_ids needs visibility: selected");
  checkSelected(selected.length);
  countItems(selected.length);
}

/** POST /org-variables: a new one. 409 when its name is taken. */
function create(
  context: Context,
  write: OrgVariables.Write,
  now: number,
): void {
  const { sql } = context;
  const name = nameOf(write.name);
  const value = checkedValue(
    write.value ?? invalid("value is required (a string)"),
  );
  const visibility =
    write.visibility ??
    invalid("visibility is required: all, private or selected");
  checkedSelection(visibility, write.selected);
  context.storage.transactionSync(() => {
    if (OrgVariablesSql.selectVariable(sql, name) !== undefined)
      conflict("Already exists - Variable already exists");
    if (OrgVariablesSql.countVariables(sql) >= MAX_VARIABLES)
      invalid(
        "at most " +
          String(MAX_VARIABLES) +
          " variables per organization",
      );
    OrgVariablesSql.insertVariable(sql, {
      name,
      value,
      visibility,
      createdAt: now,
      updatedAt: now,
    });
    OrgVariablesSql.setSelected(sql, name, write.selected ?? []);
  });
}

/** PATCH /org-variables/:name: what's given changes. One no longer "selected" forgets its selection. */
function update(
  context: Context,
  rawName: string,
  write: OrgVariables.Write,
  now: number,
): void {
  const { sql } = context;
  const name = nameOf(rawName);
  context.storage.transactionSync(() => {
    const had = OrgVariablesSql.selectVariable(sql, name) ?? notFound();
    const to = write.name === undefined ? name : nameOf(write.name);
    if (to !== name && OrgVariablesSql.selectVariable(sql, to) !== undefined)
      conflict("Already exists - Variable " + to + " already exists");
    const visibility = write.visibility ?? had.visibility;
    checkedSelection(visibility, write.selected);
    OrgVariablesSql.updateVariable(sql, name, {
      ...had,
      name: to,
      value: checkedValue(write.value ?? had.value),
      visibility,
      updatedAt: now,
    });
    if (write.selected !== undefined || visibility !== "selected")
      OrgVariablesSql.setSelected(sql, to, write.selected ?? []);
  });
}

const get = (context: Context, rawName: string): OrgVariables.Val =>
  OrgVariablesSql.selectVariable(context.sql, nameOf(rawName)) ?? notFound();

const list = (
  context: Context,
  limit: number,
  offset: number,
): OrgVariables.Page => ({
  totalCount: OrgVariablesSql.countVariables(context.sql),
  variables: OrgVariablesSql.selectVariables(context.sql, limit, offset),
});

function remove(context: Context, rawName: string): void {
  const name = nameOf(rawName);
  if (
    !context.storage.transactionSync(() =>
      OrgVariablesSql.deleteVariable(context.sql, name),
    )
  )
    notFound();
}

/** Variable `rawName`'s name, when repositories are selected for it: 409 for another, as GitHub. */
function selectable(context: Context, rawName: string): string {
  const { name, visibility } = get(context, rawName);
  if (visibility !== "selected")
    conflict("the variable's visibility isn't selected");
  return name;
}

function listSelected(
  context: Context,
  rawName: string,
  limit: number,
  offset: number,
): Codespaces.Selected {
  const name = selectable(context, rawName);
  return {
    totalCount: OrgVariablesSql.countSelected(context.sql, name),
    repoIds: OrgVariablesSql.selectSelected(context.sql, name, limit, offset),
  };
}

function setSelected(
  context: Context,
  rawName: string,
  repoIds: readonly number[],
): void {
  checkSelected(repoIds.length);
  countItems(repoIds.length);
  context.storage.transactionSync(() =>
    OrgVariablesSql.setSelected(
      context.sql,
      selectable(context, rawName),
      repoIds,
    ),
  );
}

function addSelected(context: Context, rawName: string, repoId: number): void {
  context.storage.transactionSync(() => {
    const name = selectable(context, rawName);
    OrgVariablesSql.addSelected(context.sql, name, repoId);
    checkSelected(OrgVariablesSql.countSelected(context.sql, name));
  });
}

const removeSelected = (
  context: Context,
  rawName: string,
  repoId: number,
): void =>
  OrgVariablesSql.removeSelected(
    context.sql,
    selectable(context, rawName),
    repoId,
  );

/**
 * What a run reads: by name, until the next doesn't fit in `room`, as GitHub cuts them off. Names the
 * repository has itself are passed over.
 */
function forRun(
  context: Context,
  query: OrgVariables.RunQuery,
): OrgVariables.RunAnswer {
  const except = new Set(query.except);
  const vars: Record<string, string> = {};
  let room = query.room;
  for (const { name, value } of OrgVariablesSql.selectForRun(
    context.sql,
    query.repoId,
    query.private,
  )) {
    if (except.has(name)) continue;
    room -= bytesOf(value);
    if (room < 0) break;
    vars[name] = value;
  }
  return { vars };
}

export type { Context };
export {
  addSelected,
  create,
  forRun,
  get,
  list,
  listSelected,
  remove,
  removeSelected,
  setSelected,
  update,
};
