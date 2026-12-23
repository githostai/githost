// A Project view's writes (docs/contributing/projects.md): forms posting
// to the view's own route, one op each, then a redirect (303) back to the view with the outcome in
// its address (lib/projects/moves.ts), so a reload never posts again and the view is drawn from a
// fresh read.
//
// - `op=move`: the item's place (after an item, or the top) and, across columns or lanes, their
//   values, in one PATCH with `expect`. Its answer's `before` is Undo, carried in the address and
//   then in Undo's form: nothing is kept on the server.
//   A drop in another person's lane assigns the issue in the same PATCH; the Project asks its
//   repository as the viewer.
// - `op=set`: N field values in one PATCH with one `expect`, each read by its field's kind, so the
//   Project's fields are read first. One field's Undo is an `op=paste` of what the cell held.
// - `op=add`: an issue or pull request it names (`owner/repo#12`, or its address; the directory finds
//   the repository first), else a draft by its title; then its column's and lane's values (a second PATCH, without
//   `expect`: nobody else has seen it yet).
// - `op=field`: a date field by its name, as a roadmap with none offers it.
// - `op=add-batch`: GitHub's "Add item from repository", several of one repository's at once: the
//   repository from the directory (1), then the Project's batch (1), whatever the count.
// - `op=archive` and `op=restore`: the items it names, in one write; Undo of an archive is a restore.
// - `op=view-*`: the view's own writes (viewWrite), through the Project's views (GitHub's
//   createProjectV2View and updateProjectV2View): New view, Save, Save as a new view and Duplicate,
//   Rename, Delete. Each lands on the view it made or kept, as saved, so a reload shows it.
//
// A 409 (someone changed the item since the page was drawn) changes nothing, and says what the item
// is now; the redirect's page draws it as it is.
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), then one write (1); for
// `op=set` the fields and the write (2); for `op=add` the draft and its values (2), or the repository, the item and its values (3); for `op=field`
// the field (1); for `op=archive` and `op=restore` the write (1), whatever the count; for `op=paste` the fields and the write (2), whatever the cells, and the title of one it left (1); for a view's write at most 3 (the view, then a create and its settings, or a delete
// and the views left). The page the redirect lands on is a request of its own.

import { HttpError } from "@githost/lib/http-error";
import { repoByName } from "@githost/directory/read";
import * as ProjectsClient from "@githost/repo/projects-client";
import type {
  ChangedItem,
  FieldVal,
  FramedItem,
  ItemPatch,
  ItemVal,
  ProjectPerson,
  ItemValueSet,
  ValueSet,
} from "@githost/repo/projects";
import {
  contentFacts,
  MAX_PASTE_REPOS,
  MAX_PER_CELL,
} from "@githost/repo/projects";
import type { Services } from "../services/request";
import type { ViewBack } from "./view-back";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { viewHref } from "./view-href";
import {
  dayName,
  itemTitle,
  keyName,
  keyOfValue,
  keyOn,
  OUTCOME_KEY,
  outcomeParam,
  isViewForm,
  valueOfKey,
  writeFormOf,
  type AddBatchForm,
  type AddForm,
  type Assign,
  type ArchiveForm,
  type ColumnForm,
  type ColumnWholeForm,
  type FieldForm,
  type KeySet,
  type MoveForm,
  type Outcome,
  type PasteForm,
  type SetForm,
  type ViewForm,
  type Yours,
} from "./moves";
import type {
  ViewCreate,
  ViewLayout,
  ViewPatch,
  ViewVal,
} from "@githost/repo/projects";
import type { ViewHref } from "./view-href";

/** A form's values as the PATCH sets them; a reason for one no Project write sets. */
function valueSets(
  values: readonly KeySet[],
): { readonly sets: ValueSet[] } | { readonly bad: string } {
  const sets: ValueSet[] = [];
  for (const k of values) {
    const value = valueOfKey(k.key);
    if (value === undefined)
      return { bad: "that value comes from the issue itself: change it there" };
    sets.push({ fieldId: k.fieldId, value });
  }
  return { sets };
}

const patchOf = (
  sets: readonly ValueSet[],
  position: ItemPatch["position"],
  expect: number | undefined,
  {
    assignees,
    reopen,
    holds,
  }: Pick<ItemPatch, "assignees" | "reopen" | "holds"> = {},
): ItemPatch => ({
  values: sets,
  named: [],
  archived: null,
  draft: null,
  position,
  expect: expect ?? null,
  assignees,
  reopen,
  holds,
});

/** Who a write put on the item's issue and who it took off, from what the Project answered. */
function reassigned(c: ChangedItem): {
  readonly on: readonly ProjectPerson[];
  readonly off: readonly ProjectPerson[];
} {
  const was = c.before.assignees;
  if (was === undefined) return { on: [], off: [] };
  const now = contentFacts(c.item.content)?.assignees ?? [];
  const without = (
    all: readonly ProjectPerson[],
    others: readonly ProjectPerson[],
  ) => all.filter((p) => !others.some((o) => o.id === p.id));
  return { on: without(now, was), off: without(was, now) };
}

/** " and assigned it to mara in place of rhea"; "" when no one changed. */
function assignedSaid(c: ChangedItem): string {
  const names = (people: readonly ProjectPerson[]): string =>
    people.map((p) => p.login).join(" and ");
  const { on, off } = reassigned(c);
  if (on.length === 0)
    return off.length === 0 ? "" : ` and unassigned ${names(off)}`;
  return ` and assigned it to ${names(on)}${off.length === 0 ? "" : ` in place of ${names(off)}`}`;
}

const fieldsOf = (fields: readonly FieldVal[]): ReadonlyMap<number, FieldVal> =>
  new Map(fields.map((f) => [f.fieldId, f]));

/** "Status to Done, Priority to High" (`to`), or "Status is now Done, Notes now says “…”" (`is`): the values an item holds now. */
function holds(
  item: ItemVal,
  fields: ReadonlyMap<number, FieldVal>,
  ids: readonly number[],
  verb: "to" | "is",
): string {
  return ids
    .map((fieldId) => {
      const f = fields.get(fieldId);
      const key = keyOn(item, fieldId);
      const name = f?.name ?? "a field";
      // Somebody's own words stand apart from the sentence they're in.
      const text = key.startsWith("t:");
      const value = text ? `“${keyName(f, key)}”` : keyName(f, key);
      if (verb === "to") return `${name} to ${value}`;
      if (key === "none") return `${name} is now empty`;
      return text ? `${name} now says ${value}` : `${name} is now ${value}`;
    })
    .join(", ");
}

/** Where a move left the item, as the outcome says it. */
function movedSaid(form: MoveForm, now: ChangedItem): string {
  const fields = fieldsOf(now.fields);
  const title = `“${itemTitle(now.item)}”`;
  const field = form.field === undefined ? undefined : fields.get(form.field);
  const column =
    field === undefined
      ? undefined
      : keyName(field, keyOn(now.item, field.fieldId));
  if (form.undo)
    return `Put ${title} back${column === undefined ? "" : ` in ${column}`}${assignedSaid(now)}.`;
  const crossed = form.values.some((v) => v.fieldId === form.field);
  const others = form.values
    .filter((v) => v.fieldId !== form.field)
    .map((v) => v.fieldId);
  const of = column === undefined ? "" : ` of ${column}`;
  const where =
    crossed && column !== undefined
      ? form.place?.at === "top"
        ? `to the top of ${column}`
        : `to ${column}`
      : form.place?.at === "top"
        ? `to the top${of}`
        : form.place?.at === "bottom"
          ? `to the bottom${of}`
          : column === undefined
            ? ""
            : `within ${column}`;
  const set =
    others.length === 0
      ? ""
      : ` and set ${holds(now.item, fields, others, "to")}`;
  return `Moved ${title}${where === "" ? "" : " " + where}${set}${assignedSaid(now)}.`;
}

/**
 * The item changed since the page was drawn (the flash's title says so): this write changed nothing,
 * and how the item is now. Sent again after a lost answer, the first try may be what changed it, so
 * it doesn't say it was someone else, or that nothing happened.
 */
function conflictOf(
  now: FramedItem,
  form: MoveForm | SetForm,
  verb: "moved" | "changed",
  ids: readonly number[],
  yours?: Yours,
): Outcome {
  const fields = fieldsOf(now.fields);
  const shown = ids.filter((id) => fields.has(id));
  const is =
    shown.length === 0
      ? "The view shows it as it is now."
      : `${holds(now.item, fields, shown, "is")}.`;
  const title = `“${itemTitle(now.item)}”`;
  return {
    kind: form.again ? "stood" : "conflict",
    item: form.item,
    said: form.again
      ? `${title} was changed by your first try, or by someone else. ${is}`
      : `${title} wasn't ${verb}. ${is}`,
    undo: undefined,
    ...(yours === undefined || form.again ? {} : { yours }),
  };
}

/** What a set would have saved, and what each of its fields holds now; undefined for one that only clears. */
function yoursOf(
  now: ItemVal,
  form: SetForm,
  byId: ReadonlyMap<number, FieldVal>,
): Yours | undefined {
  if (form.values.every((x) => x.raw === null)) return undefined;
  const several = form.values.length > 1;
  const sets = form.values.map((x) => {
    const v = now.values.find((y) => y.fieldId === x.fieldId);
    return {
      fieldId: x.fieldId,
      raw: x.raw ?? "",
      was: v === undefined ? "" : rawOfItem(v),
    };
  });
  const said = form.values.map((x) => {
    const f = byId.get(x.fieldId);
    const value =
      x.raw === null
        ? "nothing"
        : f?.dataType === "DATE"
          ? dayName(x.raw)
          : f?.dataType === "TEXT" || f?.dataType === "NUMBER"
            ? x.raw
            : keyName(f, x.raw);
    return several ? `${f?.name ?? "a field"} ${value}` : value;
  });
  return { said: said.join(", "), sets };
}

async function move(
  s: Services,
  projectId: number,
  form: MoveForm,
): Promise<Outcome> {
  const v = valueSets(form.values);
  if ("bad" in v) return refused(`The item wasn't moved: ${v.bad}.`);
  // Undo goes ahead while the item holds what the move set, whatever else changed; else by its time.
  const holding = valueSets(form.holds);
  const held =
    form.undo && form.holds.length > 0 && "sets" in holding
      ? holding.sets
      : undefined;
  const position =
    form.place === undefined
      ? null
      : { after: form.place.at === "top" ? null : form.place.after };
  const w = await onProject(s, "project item move", (a) =>
    ProjectsClient.patchItem(
      a,
      projectId,
      form.item,
      patchOf(v.sets, position, held === undefined ? form.expect : undefined, {
        assignees: form.assign,
        reopen: form.reopen,
        holds: held,
      }),
    ),
  );
  const ids = [
    ...new Set([
      ...(form.field === undefined ? [] : [form.field]),
      ...form.values.map((x) => x.fieldId),
    ]),
  ];
  if ("conflict" in w) return conflictOf(w.conflict, form, "moved", ids);
  return {
    kind: "moved",
    item: form.item,
    said:
      movedSaid(form, w.changed) + closeSaid(w.changed) + reopenSaid(w.changed),
    undo: form.undo ? undefined : undoOf(w.changed, form.values),
  };
}

/** What "Auto-close issue" did with the write, after what the write itself says; nothing when it had nothing to do. */
function closeSaid(c: ChangedItem): string {
  switch (c.autoClose) {
    case "closed":
      return " That closed the issue.";
    case "refused":
      return " The issue is still open: you can't close issues in its repository.";
    case "failed":
      return " The issue may still be open: its repository didn't answer. Check on its own page.";
    case null:
      return "";
  }
}

/** What Undo did with the issue the move had closed, after where it put the item. */
function reopenSaid(c: ChangedItem): string {
  switch (c.reopened) {
    case "reopened":
      return " That reopened the issue.";
    case "changed":
      return " The issue is still closed: someone has reopened or reclosed it since. Reopen it from its own page if it should be open.";
    case "refused":
      return " The issue is still closed: you can't reopen it.";
    case "failed":
      return " The issue may still be closed: its repository didn't answer. Check on its own page.";
    case null:
      return "";
  }
}

/** What Undo posts: the place and values the item had, and its time now as Undo's `expect`. */
const undoOf = (c: ChangedItem, holds: readonly KeySet[]): Outcome["undo"] => ({
  after: c.before.after,
  expect: c.item.updatedAt,
  values: c.before.values.map((b) => ({
    fieldId: b.fieldId,
    key: keyOfValue(b.value),
  })),
  assign: backOf(c),
  reopen:
    c.autoClose === "closed"
      ? (contentFacts(c.item.content)?.closedAt ?? undefined)
      : undefined,
  holds,
});

/** Those a write took off, put back, and those it put on, taken off; undefined when it changed no one. */
function backOf(c: ChangedItem): Assign | undefined {
  const { on, off } = reassigned(c);
  return on.length === 0 && off.length === 0
    ? undefined
    : { add: off.map((p) => p.id), remove: on.map((p) => p.id) };
}

/**
 * An `op=set` value as the PATCH sets it, read by its field's kind; a reason for one no Project
 * write sets, or that isn't its kind.
 */
function setOf(
  f: FieldVal | undefined,
  raw: string | null,
): ValueSet["value"] | { readonly bad: string } {
  if (f === undefined) return { bad: "that field isn't in this Project" };
  if (raw === null)
    return CUSTOM.has(f.dataType)
      ? null
      : { bad: `${f.name} comes from the issue itself` };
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
      return { optionId: raw };
    case "MULTI_SELECT":
      return { optionIds: raw.split(",") };
    case "ITERATION":
      return { iterationId: raw };
    default:
      return { bad: `${f.name} comes from the issue itself` };
  }
}

const CUSTOM: ReadonlySet<FieldVal["dataType"]> = new Set([
  "TEXT",
  "NUMBER",
  "DATE",
  "SINGLE_SELECT",
  "MULTI_SELECT",
  "ITERATION",
]);

async function set(
  s: Services,
  projectId: number,
  form: SetForm,
): Promise<Outcome> {
  // A value's kind is its field's: the fields first (a number and text look alike in a form).
  const { fields: all } = await onProject(s, "project fields", (a) =>
    ProjectsClient.fields(a, projectId),
  );
  const byId = fieldsOf(all);
  const sets: ValueSet[] = [];
  for (const x of form.values) {
    const value = setOf(byId.get(x.fieldId), x.raw);
    if (value !== null && "bad" in value)
      return refused(`The item wasn't changed: ${value.bad}.`);
    sets.push({ fieldId: x.fieldId, value });
  }
  // Only a change to what it sets is in its way: to the fields it names, where it says what they held.
  const held: ValueSet[] = form.was.map((x) => ({
    fieldId: x.fieldId,
    value: x.raw === null ? null : { raw: x.raw },
  }));
  const w = await onProject(s, "project item set", (a) =>
    ProjectsClient.patchItem(
      a,
      projectId,
      form.item,
      held.length > 0
        ? patchOf(sets, null, undefined, { holds: held })
        : patchOf(sets, null, form.expect),
    ),
  );
  const ids = form.values.map((x) => x.fieldId);
  if ("conflict" in w)
    return conflictOf(
      w.conflict,
      form,
      "changed",
      ids,
      yoursOf(w.conflict.item, form, byId),
    );
  const now = w.changed;
  const cleared = form.values.every((x) => x.raw === null);
  const names = ids.map((id) => byId.get(id)?.name ?? "a field").join(" and ");
  const outcome: Outcome = {
    kind: "set",
    item: form.item,
    said: cleared
      ? `Cleared ${names} on “${itemTitle(now.item)}”.`
      : `Set ${holds(now.item, fieldsOf(now.fields), ids, "to")} on “${itemTitle(now.item)}”.` +
        closeSaid(now),
    undo: undefined,
  };
  // One field's Undo is a paste's of one cell: what it held goes back while the cell still holds this,
  // and an issue it closed opens again. A roadmap's two dates in one go have none.
  const [only, ...more] = now.before.values;
  if (only === undefined || more.length > 0) return outcome;
  const holding = now.item.values.find((v) => v.fieldId === only.fieldId);
  const cell = {
    item: form.item,
    raw: rawOf(only.value),
    was: holding === undefined ? null : rawOfItem(holding),
    reopen:
      now.autoClose === "closed"
        ? (contentFacts(now.item.content)?.closedAt ?? null)
        : null,
    after: undefined,
  };
  return cell.raw === cell.was && cell.reopen === null
    ? outcome
    : withUndo(outcome, { fieldId: only.fieldId, sets: [cell] });
}

/** The outcome with an Undo that puts cells back, or the words that there's none where it's too long to carry. */
function withUndo(
  outcome: Outcome,
  cells: Pick<PasteForm, "fieldId" | "sets">,
): Outcome {
  const undoable: Outcome = { ...outcome, pasted: { op: "paste", ...cells } };
  return encodeURIComponent(outcomeParam(undoable)).length > MAX_UNDO_ADDRESS
    ? { ...outcome, said: `${outcome.said} Too much text to undo from here.` }
    : undoable;
}

/** A value as `op=set` and `op=paste` post it: an option's or iteration's id, several options' with commas between, a date, a number, text; null for none. */
function rawOf(v: ValueSet["value"]): string | null {
  if (v === null) return null;
  if ("raw" in v) return String(v.raw);
  if ("optionId" in v) return v.optionId;
  if ("optionIds" in v)
    return v.optionIds.length === 0 ? null : v.optionIds.join(",");
  if ("iterationId" in v) return v.iterationId;
  if ("text" in v) return v.text;
  if ("date" in v) return v.date;
  return String(v.number);
}

/** What an item holds, the same way. */
function rawOfItem(v: ItemVal["values"][number]): string {
  switch (v.kind) {
    case "text":
      return v.text;
    case "number":
      return String(v.number);
    case "date":
      return v.date;
    case "option":
      return v.optionId;
    case "options":
      return v.optionIds.join(",");
    case "iteration":
      return v.iterationId;
  }
}

/** "1 issue", "3 issues". */
const count = (n: number, one: string): string =>
  `${String(n)} ${one}${n === 1 ? "" : "s"}`;

/** How long an outcome's address may grow with what a paste's Undo carries; past it there's no Undo. */
const MAX_UNDO_ADDRESS = 12_000;

/** The items a paste left because someone changed them since: one by its title, which is one read more. */
async function leftSaid(
  s: Services,
  projectId: number,
  form: PasteForm,
  changed: readonly number[],
): Promise<string> {
  const [id] = changed;
  let who = count(changed.length, "item");
  if (changed.length === 1 && id !== undefined)
    try {
      const { item } = await onProject(s, "project item", (a) =>
        ProjectsClient.item(a, projectId, id),
      );
      who = `“${itemTitle(item)}”`;
    } catch {
      // Gone since, or not answering: what the paste did is said all the same.
    }
  const one = changed.length === 1;
  return form.undo
    ? `${who} ${one ? "wasn't" : "weren't"} put back: someone changed ${one ? "it" : "them"} since.`
    : `${who} ${one ? "wasn't" : "weren't"} changed: someone changed ${one ? "it" : "them"} after you opened this page.`;
}

/**
 * A table's paste or clear: one field's value on many items, in one write, whatever their number
 * (at most MAX_PASTE). A cell someone changed since the page was drawn is left, and said. Its Undo
 * is the same write with what each cell held before, so it leaves alone what has changed since too.
 */
async function paste(
  s: Services,
  projectId: number,
  form: PasteForm,
): Promise<Outcome> {
  const { fields: all } = await onProject(s, "project fields", (a) =>
    ProjectsClient.fields(a, projectId),
  );
  const field = fieldsOf(all).get(form.fieldId);
  const sets: ItemValueSet[] = [];
  for (const x of form.sets) {
    const value = setOf(field, x.raw);
    if (value !== null && "bad" in value)
      return refused(`Nothing was pasted: ${value.bad}.`);
    sets.push({
      itemId: x.item,
      value,
      was: x.was === null ? null : { raw: x.was },
      reopen: x.reopen,
      after: x.after,
    });
  }
  const name = field?.name ?? "a field";
  // Several cards dragged together, or sent to one place by a menu (form.moved): said as a move.
  const placed = form.sets.some((x) => x.after !== undefined);
  const w = await onProject(s, "project items set", (a) =>
    ProjectsClient.setValues(a, projectId, { fieldId: form.fieldId, sets }),
  );
  const n = w.items.length;
  const said: string[] = [];
  if (n > 0) {
    const keys = new Set(w.items.map((i) => keyOn(i, form.fieldId)));
    const [only] = keys;
    const on = `on ${count(n, "item")}`;
    const to = only === undefined ? name : keyName(field, only);
    said.push(
      form.undo
        ? placed
          ? `Put ${count(n, "item")} back.`
          : `Put ${name} back ${on}.`
        : placed
          ? `Moved ${count(n, "item")} ${form.sets.every((x) => x.raw === x.was) ? "within" : "to"} ${to}.`
          : form.sets.every((x) => x.raw === null)
            ? `Cleared ${name} ${on}.`
            : keys.size === 1 && only !== undefined
              ? form.moved
                ? `Moved ${count(n, "item")} to ${keyName(field, only)}.`
                : `Set ${name} to ${keyName(field, only)} ${on}.`
              : `Set ${name} ${on}.`,
    );
  }
  const closed = (how: string) =>
    w.before.filter((b) => b.autoClose === how).length;
  const reopened = (how: string) =>
    w.before.filter((b) => b.reopened === how).length;
  if (closed("closed") > 0)
    said.push(`That closed ${count(closed("closed"), "issue")}.`);
  if (closed("refused") > 0)
    said.push(
      `${count(closed("refused"), "issue")} stayed open: you can't close issues there.`,
    );
  if (reopened("reopened") > 0)
    said.push(`That reopened ${count(reopened("reopened"), "issue")}.`);
  const shut = reopened("changed") + reopened("refused");
  if (shut > 0) said.push(`${count(shut, "issue")} stayed closed.`);
  const unsure = closed("failed") + reopened("failed");
  if (unsure > 0)
    said.push(
      `${count(unsure, "issue")} may not have been ${closed("failed") > 0 ? "closed" : "reopened"}: the repository didn't answer.`,
    );
  if (w.changed.length > 0)
    said.push(await leftSaid(s, projectId, form, w.changed));
  if (w.waiting.length > 0)
    said.push(
      `${count(w.waiting.length, "item")} not set yet: ${name} is set in ${String(MAX_PASTE_REPOS)} repositories at a time. ${placed ? "Move them again" : "Paste again"} for the rest.`,
    );
  const gone = form.sets.length - n - w.changed.length - w.waiting.length;
  if (gone > 0)
    said.push(
      `${count(gone, "item")} left out: gone, or in a repository you don't read.`,
    );
  const after = new Map(w.items.map((i) => [i.itemId, i]));
  const outcome: Outcome = {
    kind: n === 0 && w.changed.length > 0 ? "conflict" : "set",
    item: undefined,
    said: said.join(" "),
    undo: undefined,
  };
  if (form.undo || n === 0) return outcome;
  return withUndo(outcome, {
    fieldId: form.fieldId,
    // The last one placed goes back first, so each finds the item it came after where it was.
    sets: w.before.toReversed().map((b) => {
      const now = after
        .get(b.itemId)
        ?.values.find((v) => v.fieldId === form.fieldId);
      return {
        item: b.itemId,
        raw: rawOf(b.value),
        was: now === undefined ? null : rawOfItem(now),
        reopen: b.closedAt,
        after: b.after,
      };
    }),
  });
}

async function add(
  s: Services,
  projectId: number,
  form: AddForm,
): Promise<Outcome> {
  const v = valueSets(form.values);
  if ("bad" in v) return refused(`Nothing was added: ${v.bad}.`);
  const what = form.what;
  let made: Awaited<ReturnType<typeof ProjectsClient.addDraft>>;
  if ("ref" in what) {
    // An issue or pull request it names: its repository from the directory, then the Project adds it
    // (and answers 404 for one the viewer can't read).
    const { owner, repo, number } = what.ref;
    s.budget.spend("directory repo by name");
    const found = await repoByName(await s.directory(), owner, repo);
    if (found === undefined)
      return refused(
        `Nothing was added: there's no repository ${owner}/${repo} you can see.`,
      );
    try {
      made = await onProject(s, "project item add", (a) =>
        ProjectsClient.addItem(a, projectId, {
          repoId: found.id,
          owner: found.owner,
          repo: found.name,
          number,
        }),
      );
    } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 404) throw e;
      return refused(
        `Nothing was added: there's no issue or pull request ${owner}/${repo}#${String(number)} you can see.`,
      );
    }
  } else {
    made = await onProject(s, "project draft add", (a) =>
      ProjectsClient.addDraft(a, projectId, {
        title: what.draft,
        body: "",
        assignees: [],
      }),
    );
  }
  return withValues(s, projectId, made.item, v.sets, form.field);
}

/**
 * An item just added, given the column's or group's values it was added from (one write), and the
 * outcome that marks it: "Added “X” to Todo."
 */
async function withValues(
  s: Services,
  projectId: number,
  item: ItemVal,
  sets: Parameters<typeof patchOf>[0],
  fieldId: number | undefined,
): Promise<Outcome> {
  const title = `“${itemTitle(item)}”`;
  const itemId = item.itemId;
  if (sets.length === 0)
    return {
      kind: "added",
      item: itemId,
      said: `Added ${title}.`,
      undo: undefined,
    };
  try {
    const w = await onProject(s, "project draft values", (a) =>
      ProjectsClient.patchItem(
        a,
        projectId,
        itemId,
        patchOf(sets, null, undefined),
      ),
    );
    const now = ProjectsClient.changed(w);
    const fields = fieldsOf(now.fields);
    const field = fieldId === undefined ? undefined : fields.get(fieldId);
    const to =
      field === undefined
        ? ""
        : ` to ${keyName(field, keyOn(now.item, field.fieldId))}`;
    return {
      kind: "added",
      item: itemId,
      said: `Added ${title}${to}.`,
      undo: undefined,
    };
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    return {
      kind: "refused",
      item: itemId,
      said:
        e.status >= 500
          ? `Added ${title}, but we can't tell yet whether its fields were set. Open it to check.`
          : `Added ${title}, but its values weren't set: ${e.message}.`,
      undo: undefined,
    };
  }
}

/**
 * GitHub's "Create new issue" from a Project, its last step: an issue the repository's New issue just
 * opened, added to the Project it was started from with that column's or group's values (2
 * subrequests at most). Where the view goes back to, with the new card marked.
 */
export async function addOpenedTo(
  s: Services,
  back: ViewBack,
  issue: {
    readonly repoId: number;
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
  },
): Promise<string> {
  const v = valueSets(back.values);
  let outcome: Outcome;
  if ("bad" in v)
    outcome = refused(
      `Opened ${issue.owner}/${issue.repo}#${String(issue.number)}, but not added: ${v.bad}.`,
    );
  else
    try {
      const made = await onProject(s, "project item add", (a) =>
        ProjectsClient.addItem(a, back.projectId, issue),
      );
      outcome = await withValues(
        s,
        back.projectId,
        made.item,
        v.sets,
        back.field,
      );
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      const opened = `Opened ${issue.owner}/${issue.repo}#${String(issue.number)}`;
      outcome = refused(
        e.status >= 500
          ? `${opened}, but we can't tell yet whether it was added to this project. If it isn't here, add it: it can't be added twice.`
          : `${opened}, but it wasn't added to this project: ${e.message.replace(/\.$/, "")}.`,
      );
    }
  return withOutcome(back.path, outcome);
}

/** A roadmap's date fields, made: it uses them from the next read, so it says what to do next. */
async function newFields(
  s: Services,
  projectId: number,
  form: FieldForm,
): Promise<Outcome> {
  const made: string[] = [];
  // One after the other (two at most), so they're in the order the form names them.
  for (const name of form.names) {
    try {
      await onProject(s, "project field create", (a) =>
        ProjectsClient.createField(a, projectId, {
          name,
          dataType: "DATE",
          options: [],
          iteration: null,
        }),
      );
    } catch (e) {
      const first = made[0];
      if (first === undefined || !(e instanceof HttpError)) throw e;
      return refused(
        e.status >= 500
          ? `Added the date field “${first}”, but we can't tell yet whether “${name}” was added. If “${name}” isn't here, add only that one.`
          : `Added the date field “${first}”, but not “${name}”: ${e.message.replace(/\.$/, "")}.`,
      );
    }
    made.push(name);
  }
  const names = made.map((n) => `“${n}”`).join(" and ");
  return {
    kind: "added",
    item: undefined,
    said:
      made.length === 1
        ? `Added the date field ${names}. Give an item a date on its row.`
        : `Added the date fields ${names}. Give an item its dates on its row.`,
    undo: undefined,
  };
}

/** What an archive or a restore did, by the items it changed: the one by its title, several by count. */
export function archivedSaid(
  op: ArchiveForm["op"],
  items: readonly ItemVal[],
): string {
  const [one] = items;
  const what =
    items.length === 1 && one !== undefined
      ? `“${itemTitle(one)}”`
      : `${items.length} items`;
  return `${op === "archive" ? "Archived" : "Restored"} ${what}.`;
}

/** Said when an archive or a restore changed nothing: each item was so already, or is gone. */
export const archivedNone = (form: ArchiveForm): string => {
  const one = form.items.length === 1;
  const it = one ? "that item is" : "those items are";
  return `Nothing changed: ${it} ${form.op === "archive" ? "archived" : "restored"} already, or gone.`;
};

async function archive(
  s: Services,
  projectId: number,
  form: ArchiveForm,
): Promise<Outcome> {
  const { items } = await onProject(s, "project archive", (a) =>
    ProjectsClient.setArchived(a, projectId, {
      items: form.items,
      archived: form.op === "archive",
    }),
  );
  if (items.length === 0) return refused(archivedNone(form));
  const said = archivedSaid(form.op, items);
  return form.op === "archive"
    ? {
        kind: "archived",
        item: undefined,
        said,
        undo: undefined,
        archived: items.map((i) => i.itemId),
      }
    : {
        kind: "restored",
        item: items.length === 1 ? items[0]?.itemId : undefined,
        said,
        undo: undefined,
      };
}

/** "3 items", "1 item". */
const items = (n: number): string =>
  `${String(n)} ${n === 1 ? "item" : "items"}`;

/**
 * GitHub's "Add selected items": the repository from the directory, then the Project adds them all
 * in one write (POST /items/batch), each with the column's or group's values it was opened from.
 */
async function addBatch(
  s: Services,
  projectId: number,
  form: AddBatchForm,
): Promise<Outcome> {
  const v = valueSets(form.values);
  if ("bad" in v) return refused(`Nothing was added: ${v.bad}.`);
  s.budget.spend("directory repo by name");
  const found = await repoByName(await s.directory(), form.owner, form.repo);
  if (found === undefined)
    // Said as the API says an item it can't read, so a private repository's name tells
    // nobody it exists.
    return refused(
      `Nothing was added: ${items(form.numbers.length)} couldn't be found, or you can't read ${form.numbers.length === 1 ? "it" : "them"}.`,
    );
  const done = await onProject(s, "project items add", (a) =>
    ProjectsClient.addItems(a, projectId, {
      repoId: found.id,
      owner: found.owner,
      repo: found.name,
      numbers: form.numbers,
      values: v.sets,
      named: [],
    }),
  );
  const parts = [
    done.added.length > 0 ? `Added ${items(done.added.length)}.` : "",
    done.already.length > 0
      ? `${items(done.already.length)} ${done.already.length === 1 ? "was" : "were"} here already.`
      : "",
    done.unreadable.length > 0
      ? `${items(done.unreadable.length)} couldn't be found, or you can't read ${done.unreadable.length === 1 ? "it" : "them"}.`
      : "",
  ].filter((x) => x !== "");
  return {
    kind: done.added.length > 0 ? "added" : "refused",
    // The first one added is marked, and the view brings it into sight: on a long board the
    // column it went to may be far from where the page opens.
    item: done.added[0]?.itemId,
    said:
      done.added.length > 0
        ? parts.join(" ")
        : `Nothing was added: ${parts.join(" ")}`,
    undo: undefined,
  };
}

/** What a delete took, and what it left: an issue is where it was, a draft is nowhere. */
export function deletedSaid(item: ItemVal): string {
  const c = item.content;
  if (c.type === "DraftIssue") return `Deleted the draft “${itemTitle(item)}”.`;
  if (c.type === "Redacted")
    return "Deleted a redacted item from this project. It's still in its repository.";
  const what = c.type === "PullRequest" ? "pull request" : "issue";
  return `Deleted “${itemTitle(item)}” from this project. The ${what} is still in ${c.facts.owner}/${c.facts.repo}.`;
}

/** One item deleted, and what it was, from the delete's own answer (1 subrequest). */
export async function deleteFromProject(
  s: Services,
  projectId: number,
  itemId: number,
): Promise<string> {
  const { item } = await onProject(s, "project item delete", (a) =>
    ProjectsClient.deleteItem(a, projectId, itemId),
  );
  return deletedSaid(item);
}

const refused = (said: string): Outcome => ({
  kind: "refused",
  item: undefined,
  said,
  undo: undefined,
});

/** A refusal from the Project, said for the person. */
function refusedBy(e: HttpError): Outcome {
  if (e.status === 403 || e.status === 401)
    return refused("You can't change items in this Project.");
  if (e.status === 404)
    return refused(
      "That item isn't in this Project now. The board shows it as it is.",
    );
  return refused(`Nothing changed: ${e.message.replace(/\.$/, "")}.`);
}

const PATCH_NONE: ViewPatch = {
  name: null,
  layout: null,
  filter: null,
  visibleFields: null,
  sortBy: null,
  groupBy: null,
  verticalGroupBy: null,
  sliceBy: null,
  fieldSums: null,
  roadmap: null,
  columns: null,
  after: null,
};

/** The address's unsaved changes as a PATCH of the saved view `v` (Save). */
function changesOf(href: ViewHref, v: ViewVal): ViewPatch {
  const o = href.overrides;
  const layout = o.layout ?? null;
  const roadmapChanged =
    o.zoom !== undefined ||
    o.startField !== undefined ||
    o.targetField !== undefined ||
    o.markers !== undefined;
  return {
    ...PATCH_NONE,
    layout,
    // "" clears a filter; an address without one leaves it.
    filter: o.filter ?? null,
    // A roadmap shows no fields (GitHub refuses them for one).
    visibleFields:
      (layout ?? v.layout) === "roadmap" ? null : (o.visibleFields ?? null),
    sortBy: o.sortBy ?? null,
    groupBy: o.groupBy ?? null,
    verticalGroupBy:
      o.verticalGroupBy !== undefined && o.verticalGroupBy.length > 0
        ? o.verticalGroupBy
        : null,
    sliceBy: o.sliceBy === undefined ? null : { field: o.sliceBy },
    fieldSums: o.fieldSums ?? null,
    roadmap: roadmapChanged
      ? {
          zoom: o.zoom ?? v.roadmap.zoom,
          startField: o.startField ?? v.roadmap.startField,
          targetField: o.targetField ?? v.roadmap.targetField,
          markers: o.markers ?? v.roadmap.markers,
        }
      : null,
  };
}

/** A new view like `v`, with the address's changes if `changes`: what POST /views takes. */
function copyOf(
  v: ViewVal,
  name: string,
  href: ViewHref | undefined,
): ViewCreate {
  const p = href === undefined ? PATCH_NONE : changesOf(href, v);
  const layout: ViewLayout = p.layout ?? v.layout;
  const filter =
    p.filter === null ? v.filter : p.filter === "" ? null : p.filter;
  return {
    name,
    layout,
    filter,
    // A roadmap shows no fields (GitHub refuses them for one); a table or board made from a
    // roadmap gets its layout's own.
    visibleFields:
      layout === "roadmap"
        ? null
        : (p.visibleFields ??
          (v.layout === "roadmap" ? null : v.visibleFields)),
    sortBy: p.sortBy ?? v.sortBy,
    groupBy: p.groupBy ?? v.groupBy,
    verticalGroupBy: p.verticalGroupBy ?? v.verticalGroupBy,
    sliceBy: p.sliceBy === null ? v.sliceBy : p.sliceBy.field,
    fieldSums: p.fieldSums ?? v.fieldSums,
    roadmap: p.roadmap ?? v.roadmap,
    columns: v.columns,
  };
}

/** What a column's write did. */
function columnSaid(name: string, set: ColumnForm["set"]): string {
  if ("hidden" in set)
    return set.hidden
      ? `Hid the column “${name}”. Its items are as they were, and Show brings it back, after the last column.`
      : `“${name}” shows again.`;
  return set.limit === null
    ? `“${name}” has no limit now.`
    : `“${name}” has a limit of ${set.limit}.`;
}

/** A view's write, made: where it lands (a view's path), and what it says there. */
async function viewWrite(
  s: Services,
  projectId: number,
  projectPath: string,
  n: number,
  href: ViewHref,
  form: ViewForm,
): Promise<{ readonly to: string; readonly outcome: Outcome }> {
  const at = (number: number): string =>
    projectPath + "/views/" + String(number);
  const said = (to: string, words: string) => ({
    to,
    outcome: {
      kind: "view" as const,
      item: undefined,
      said: words,
      undo: undefined,
    },
  });
  if (form.op === "view-new") {
    const { views } = await onProject(s, "project views", (a) =>
      ProjectsClient.views(a, projectId),
    );
    // GitHub's name for a new view: "View <n>", n one past the views there are.
    const name = "View " + String(views.length + 1);
    const { view } = await onProject(s, "project view create", (a) =>
      ProjectsClient.createView(a, projectId, {
        name,
        layout: form.layout,
        filter: null,
        visibleFields: null,
        sortBy: [],
        groupBy: [],
        verticalGroupBy: [],
        sliceBy: null,
        fieldSums: null,
        roadmap: null,
        columns: null,
      }),
    );
    return said(
      at(view.number),
      `Made “${view.name}”. Rename it from its tab's menu.`,
    );
  }
  if (form.op === "view-rename") {
    const { view } = await onProject(s, "project view rename", (a) =>
      ProjectsClient.patchView(a, projectId, n, {
        ...PATCH_NONE,
        name: form.name,
      }),
    );
    return said(href.with({}), `Renamed the view “${view.name}”.`);
  }
  if (form.op === "view-move") {
    // Saved at once, as GitHub's: the order is the Project's, not an unsaved change of this view.
    const { view } = await onProject(s, "project view move", (a) =>
      ProjectsClient.patchView(a, projectId, form.view, {
        ...PATCH_NONE,
        after: { viewNumber: form.after },
      }),
    );
    return said(href.with({}), `Moved the view “${view.name}”.`);
  }
  if (form.op === "view-delete") {
    const { view } = await onProject(s, "project view delete", (a) =>
      ProjectsClient.deleteView(a, projectId, n),
    );
    const { views } = await onProject(s, "project views", (a) =>
      ProjectsClient.views(a, projectId),
    );
    const first = [...views].sort((a, b) => a.position - b.position)[0];
    return said(
      first === undefined ? projectPath : at(first.number),
      `Deleted the view “${view.name}”. Its items are as they were.`,
    );
  }
  if (form.op === "view-column") {
    await onProject(s, "project column", (a) =>
      ProjectsClient.patchColumn(a, projectId, n, {
        key: form.key,
        limit: "limit" in form.set ? form.set.limit : undefined,
        hidden: "hidden" in form.set ? form.set.hidden : undefined,
      }),
    );
    return said(href.with({}), columnSaid(form.name, form.set));
  }
  if (form.op === "view-column-new") {
    // The field as it is now, so an option someone else just added stays (expectUpdatedAt: 409 else).
    const { field } = await onProject(s, "project field", (a) =>
      ProjectsClient.field(a, projectId, form.fieldId),
    );
    if (field.dataType !== "SINGLE_SELECT")
      return {
        to: href.with({}),
        outcome: refused(`Only a single select's board takes new columns.`),
      };
    const taken = field.options.find(
      (o) => o.name.toLowerCase() === form.name.toLowerCase(),
    );
    if (taken !== undefined)
      return {
        to: href.with({}),
        outcome: refused(`There's a column called “${taken.name}” already.`),
      };
    await onProject(s, "project field patch", (a) =>
      ProjectsClient.patchField(a, projectId, form.fieldId, {
        name: null,
        iteration: null,
        options: [
          ...field.options,
          {
            id: null,
            name: form.name,
            color: form.color,
            description: form.description,
          },
        ],
        expectUpdatedAt: field.updatedAt,
      }),
    );
    return said(
      href.with({}),
      `Added the column “${form.name}”. ${field.name} has it in every view.`,
    );
  }
  if (form.op === "view-option") {
    await onProject(s, "project option", (a) =>
      ProjectsClient.patchOption(a, projectId, form.fieldId, {
        id: form.key,
        name: form.name,
        color: form.color,
        description: form.description,
      }),
    );
    return said(href.with({}), `Saved the column “${form.name}”.`);
  }
  if (form.op === "view-column-delete") {
    // The field as it is now, so an option someone else just added stays (expectUpdatedAt: 409 else).
    const { field } = await onProject(s, "project field", (a) =>
      ProjectsClient.field(a, projectId, form.fieldId),
    );
    const option =
      field.dataType === "SINGLE_SELECT"
        ? field.options.find((o) => o.id === form.key)
        : undefined;
    if (option === undefined)
      return {
        to: href.with({}),
        outcome: refused(
          `“${form.name}” isn't one of ${field.name}'s options now. Nothing was changed.`,
        ),
      };
    if (field.options.length <= 1)
      return {
        to: href.with({}),
        outcome: refused(
          `${field.name} keeps at least one option, so “${option.name}” stays.`,
        ),
      };
    await onProject(s, "project field patch", (a) =>
      ProjectsClient.patchField(a, projectId, form.fieldId, {
        name: null,
        iteration: null,
        options: field.options.filter((o) => o.id !== option.id),
        expectUpdatedAt: field.updatedAt,
      }),
    );
    return said(
      href.with({}),
      `Deleted the column “${option.name}” from ${field.name}, in every view. Its items have no ${field.name} now.`,
    );
  }
  if (form.op === "view-column-archive")
    return {
      to: href.with({}),
      outcome: await archiveColumn(s, projectId, n, href, form),
    };
  const { view: v } = await onProject(s, "project view", (a) =>
    ProjectsClient.view(a, projectId, n),
  );
  if (form.op === "view-save") {
    const { view } = await onProject(s, "project view save", (a) =>
      ProjectsClient.patchView(a, projectId, n, changesOf(href, v)),
    );
    return said(href.saved(), `Saved your changes to “${view.name}”.`);
  }
  const copy = copyOf(v, form.name, form.changes ? href : undefined);
  const { view: made } = await onProject(s, "project view create", (a) =>
    ProjectsClient.createView(a, projectId, copy),
  );
  const at0 = href.overrides.at;
  const to = at(made.number) + (at0 === undefined ? "" : "?at=" + at0);
  return said(
    to,
    `Made “${made.name}”${form.changes ? ", with your changes" : `, a copy of “${v.name}”`}.`,
  );
}

/**
 * GitHub's "Archive all" on a board column: the items the view shows in it, under its filter and
 * slice as the address has them, read in one grid read without lanes and archived in one write. A
 * column of more than one read's worth (MAX_PER_CELL) archives that many, and says how many stay.
 */
async function archiveColumn(
  s: Services,
  projectId: number,
  n: number,
  href: ViewHref,
  form: ColumnWholeForm,
): Promise<Outcome> {
  const grid = await onProject(s, "project view grid", (a) =>
    ProjectsClient.grid(a, projectId, n, {
      ...href.query(),
      layout: "board",
      groupBy: [],
      perCell: MAX_PER_CELL,
    }),
  );
  const cell = grid.groups[0]?.cells.find((c) => c.column === form.key);
  const ids = (cell?.rows ?? []).map((r) => r.itemId);
  if (cell === undefined || ids.length === 0)
    return refused(
      `Nothing changed: “${form.name}” has no items in this view.`,
    );
  const { items } = await onProject(s, "project archive", (a) =>
    ProjectsClient.setArchived(a, projectId, { items: ids, archived: true }),
  );
  if (items.length === 0)
    return refused(archivedNone({ op: "archive", items: ids }));
  const rest = cell.count - ids.length;
  return {
    kind: "archived",
    item: undefined,
    said:
      `${archivedSaid("archive", items).replace(/\.$/, "")} from “${form.name}”.` +
      (rest > 0
        ? ` ${rest === 1 ? "One more stays" : `${rest} more stay`}: Archive all again for ${rest === 1 ? "it" : "them"}.`
        : ""),
    undo: undefined,
    archived: items.map((i) => i.itemId),
  };
}

/**
 * A view's write, made: where to send the person next (the view, its outcome in the address);
 * undefined when the route names no Project (or one the viewer can't see).
 */
export async function projectWrite(
  s: Services,
  route: ProjectRoute,
  url: URL,
  request: Request,
): Promise<string | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const form = writeFormOf(
    await request.formData().catch(() => new FormData()),
  );
  const href = viewHref(url);
  const viewNumber = /\/views\/([1-9]\d{0,9})$/.exec(href.base)?.[1];
  if (!("bad" in form) && isViewForm(form) && viewNumber !== undefined) {
    const projectPath = href.base.replace(/\/views\/[^/]+$/, "");
    let landed: { readonly to: string; readonly outcome: Outcome };
    try {
      landed = await viewWrite(
        s,
        found.id,
        projectPath,
        Number(viewNumber),
        href,
        form,
      );
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) throw e;
      landed = {
        to: href.with({}),
        outcome:
          e.status === 403 || e.status === 401
            ? refused("You can't change this Project's views.")
            : refused(`Nothing changed: ${e.message.replace(/\.$/, "")}.`),
      };
    }
    return withOutcome(landed.to, landed.outcome);
  }
  let outcome: Outcome;
  try {
    outcome =
      "bad" in form
        ? refused(`Nothing changed: ${form.bad}.`)
        : form.op === "check-owners"
          ? await checkOwners(s, found.id)
          : form.op === "move"
            ? await move(s, found.id, form)
            : form.op === "set"
              ? await set(s, found.id, form)
              : form.op === "field"
                ? await newFields(s, found.id, form)
                : form.op === "add"
                  ? await add(s, found.id, form)
                  : form.op === "add-batch"
                    ? await addBatch(s, found.id, form)
                    : form.op === "archive" || form.op === "restore"
                      ? await archive(s, found.id, form)
                      : form.op === "paste"
                        ? await paste(s, found.id, form)
                        : form.op === "delete"
                          ? {
                              kind: "deleted",
                              item: undefined,
                              said: await deleteFromProject(
                                s,
                                found.id,
                                form.item,
                              ),
                              undo: undefined,
                            }
                          : refused("Nothing changed: the form names no view.");
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    outcome = refusedBy(e);
  }
  // Back to the view as it was asked for, its overrides kept (a cell's Load more isn't: the board
  // is drawn again from its first pages).
  return withOutcome(href.with({}), outcome);
}

/** Check the next owners whose items this page hasn't shown (POST /owners/check), saying what's left. */
export async function checkOwners(
  s: Services,
  projectId: number,
): Promise<Outcome> {
  const { left } = await onProject(s, "project owners check", (a) =>
    ProjectsClient.checkOwners(a, projectId),
  );
  return {
    kind: "checked",
    item: undefined,
    said:
      left === 0
        ? "Checked the other owners."
        : `Checked three more owners. ${String(left)} more to check: check again to see their items.`,
    undo: undefined,
  };
}

/** `to`, with the outcome in its address for the page to say. */
function withOutcome(to: string, outcome: Outcome): string {
  const q = new URLSearchParams({
    [OUTCOME_KEY]: outcomeParam(outcome),
  }).toString();
  return to + (to.includes("?") ? "&" : "?") + q;
}
