// One Project item's own fields (text, number, date, single and multiple select, iteration), each with
// its value, and the one write that sets those changed: what an issue's sidebar opens for a Project it's
// in (pages/[owner]/[repo]/issues/[n]/projects/[project]/fields/index.astro), drawn by
// components/projects/ItemFields.astro. The fields that come from the issue itself (title, assignees,
// labels and the rest) aren't here: they're set on the issue.
//
// Bounds, in subrequests: the item with its Project's fields (1). Saving: the one PATCH (1).

import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "@githost/repo/projects-client";
import type { FieldVal, ItemVal, ProjectVal } from "@githost/repo/projects";
import type { Services } from "../services/request";
import { keyOn } from "./moves";
import { onProject } from "./on-project";

const OWN: ReadonlySet<FieldVal["dataType"]> = new Set([
  "TEXT",
  "NUMBER",
  "DATE",
  "SINGLE_SELECT",
  "MULTI_SELECT",
  "ITERATION",
]);

/** A field of the item's own, with its value as a form carries it ("" for none). */
export interface OwnField {
  readonly field: FieldVal;
  /** Text and number as typed, a date as YYYY-MM-DD, an option's or iteration's id, options' ids comma-separated. */
  readonly value: string;
}

export interface ItemFields {
  readonly project: ProjectVal;
  readonly item: ItemVal;
  readonly fields: readonly OwnField[];
}

/** A value's key (moves.ts keyOn) as a form carries it: "" for none, the text or number without its mark. */
export function formValue(key: string): string {
  if (key === "none") return "";
  return /^[tnd]:/.test(key) ? key.slice(2) : key;
}

/**
 * Item `itemId` of Project `projectId`, when it's issue or pull request `number` of repository
 * `repoId`, with its own fields in the Project's order; undefined where the Project isn't one the
 * viewer reads, or the item isn't that issue. One call.
 */
export async function itemFields(
  s: Services,
  repoId: number,
  number: number,
  projectId: number,
  itemId: number,
): Promise<ItemFields | undefined> {
  const framed = await onProject(s, "project item", (a) =>
    ProjectsClient.item(a, projectId, itemId),
  ).catch((e: unknown) => {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return undefined;
    throw e;
  });
  if (framed === undefined) return undefined;
  const c = framed.item.content;
  if (
    (c.type !== "Issue" && c.type !== "PullRequest") ||
    c.facts.repoId !== repoId ||
    c.facts.number !== number
  )
    return undefined;
  return ownOf(framed);
}

/** An item read with its Project's fields, as its own fields with their values. */
export function ownOf(framed: {
  readonly project: ProjectVal;
  readonly item: ItemVal;
  readonly fields: readonly FieldVal[];
}): ItemFields {
  return {
    project: framed.project,
    item: framed.item,
    fields: [...framed.fields]
      .filter((f) => OWN.has(f.dataType))
      .sort((a, b) => a.position - b.position)
      .map((field) => ({
        field,
        value: formValue(keyOn(framed.item, field.fieldId)),
      })),
  };
}

/** Names as a sentence lists them: "Priority", "Priority and Estimate", "Priority, Estimate and Notes". */
export const listed = (xs: readonly string[]): string =>
  xs.length <= 1
    ? (xs[0] ?? "")
    : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1) ?? ""}`;

/** A form's getters for saveItemFields: `f_<id>` (a multiple select's ticks joined) and `was_<id>`. */
export function postedOf(form: FormData): { posted: Posted; was: Posted } {
  const one = (k: string) => {
    const v = form.get(k);
    return typeof v === "string" ? v : "";
  };
  return {
    posted: (id, multiple) =>
      multiple
        ? form
            .getAll(`f_${String(id)}`)
            .filter((v): v is string => typeof v === "string")
            .join(",")
        : one(`f_${String(id)}`),
    was: (id) => one(`was_${String(id)}`),
  };
}

/** A field's value as a form posted it: one string, or a multiple select's ticked options joined. */
export type Posted = (fieldId: number, multiple: boolean) => string;

type ValueOf = Parameters<
  typeof ProjectsClient.patchItem
>[3]["values"][number]["value"];

/** What a posted value sets, null to clear it, or why it can't. */
export function valueOf(
  f: FieldVal,
  raw: string,
): ValueOf | { readonly bad: string } {
  if (raw === "") return null;
  switch (f.dataType) {
    case "TEXT":
      return { text: raw };
    case "NUMBER": {
      const n = Number(raw);
      return Number.isFinite(n)
        ? { number: n }
        : { bad: `${f.name} takes a number` };
    }
    case "DATE":
      return /^\d{4}-\d{2}-\d{2}$/.test(raw)
        ? { date: raw }
        : { bad: `${f.name} takes a date, YYYY-MM-DD` };
    case "SINGLE_SELECT":
      return f.options.some((o) => o.id === raw)
        ? { optionId: raw }
        : { bad: `that isn't one of ${f.name}'s options any more` };
    case "MULTI_SELECT": {
      const ids = raw.split(",");
      return ids.every((id) => f.options.some((o) => o.id === id))
        ? { optionIds: ids }
        : { bad: `one of those isn't among ${f.name}'s options any more` };
    }
    case "ITERATION":
      return (f.iteration?.iterations ?? []).some((i) => i.id === raw)
        ? { iterationId: raw }
        : { bad: `that isn't one of ${f.name}'s iterations any more` };
    default:
      return { bad: `${f.name} comes from the issue itself` };
  }
}

/** A posted value to compare: a multiple select's options in one order, whichever the form sent them in. */
const norm = (v: string, multiple: boolean): string =>
  multiple
    ? v
        .split(",")
        .filter((x) => x !== "")
        .sort()
        .join(",")
    : v.replace(/\r\n?/g, "\n").trim();

/** Where a field is on the page, for a message about it to lead to. */
export const fieldAnchor = (fieldId: number): string => `if-${String(fieldId)}`;

/** What a form that wasn't saved posted, for the form drawn again to hold. */
export interface Unsaved {
  readonly posted: Posted;
  readonly was: Posted;
}

/**
 * A field as the form drawn again holds it: what was typed there, and `theirs` when someone else
 * changed it since the form was first drawn. One nobody typed in shows what's stored.
 */
export function fieldAgain(
  { field, value }: OwnField,
  { posted, was }: Unsaved,
): { readonly value: string; readonly theirs: boolean } {
  const multiple = field.dataType === "MULTI_SELECT";
  const same = (a: string, b: string) =>
    norm(a, multiple) === norm(b, multiple);
  const typed = posted(field.fieldId, multiple);
  const shown = was(field.fieldId, multiple);
  if (same(typed, shown)) return { value, theirs: false };
  return { value: typed, theirs: !same(value, shown) && !same(value, typed) };
}

/**
 * Set every field whose posted value differs from what the page showed (`was`), in one write.
 * Returns the names of the fields changed, or why nothing was, in a sentence: with `now`, because someone else
 * changed one of those since, and what the item holds instead.
 */
export async function saveItemFields(
  s: Services,
  at: ItemFields,
  posted: Posted,
  was: Posted,
): Promise<
  | { readonly changed: readonly string[] }
  | { readonly bad: string; readonly now?: ItemFields }
> {
  const values: { fieldId: number; value: ValueOf }[] = [];
  const holds: typeof values = [];
  const changed: string[] = [];
  for (const { field } of at.fields) {
    const multiple = field.dataType === "MULTI_SELECT";
    const raw = norm(posted(field.fieldId, multiple), multiple);
    const shown = was(field.fieldId, multiple);
    if (raw === norm(shown, multiple)) continue;
    const value = valueOf(field, raw);
    if (value !== null && "bad" in value)
      return { bad: `${value.bad.replace(/^./, (c) => c.toUpperCase())}.` };
    values.push({ fieldId: field.fieldId, value });
    holds.push({
      fieldId: field.fieldId,
      value: shown === "" ? null : { raw: shown },
    });
    changed.push(field.name);
  }
  if (values.length === 0) return { changed };
  const w = await onProject(s, "project item fields", (a) =>
    ProjectsClient.patchItem(a, at.project.id, at.item.itemId, {
      values,
      named: [],
      archived: null,
      draft: null,
      position: null,
      expect: null,
      holds,
    }),
  );
  if ("changed" in w) return { changed };
  const now = ownOf(w.conflict);
  const theirs = now.fields
    .filter((f) => fieldAgain(f, { posted, was }).theirs)
    .map((f) => f.field.name);
  return {
    bad: `Someone changed ${theirs.length === 0 ? "it" : listed(theirs)} after you opened this. What you typed is still here, with what it says now. Save again to put yours in its place.`,
    now,
  };
}
