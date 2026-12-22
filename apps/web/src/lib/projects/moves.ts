// What a Project view's writes say (docs/contributing/projects.md), apart
// from making them: a heading's key as the value a write sets, a key's name, a posted form read,
// and the outcome a write's redirect carries back to the page (with Undo's before state in it, not
// in server memory).
//
// A key is the Grid's (projects-grid.ts keysOf): an option's or iteration's id, `t:`/`n:`/`d:` and a
// custom field's text, number or date, "none" for "No <field>". Assignees, labels, repositories,
// milestones, types and parents (`u:`, `l:`, `r:`, `m:`, `y:`, `p:`) come from the issue itself, so
// they aren't a field's value here. A drop in another person's lane assigns the issue in its
// repository (Assign); a lane by any other of those takes no drop from another lane.

import type {
  FieldVal,
  ItemVal,
  OptionColor,
  ValueSet,
  ViewLayout,
} from "@githost/repo/projects";

/** One field's value a form sets, by the Grid's key for it. */
export interface KeySet {
  readonly fieldId: number;
  readonly key: string;
}

const FROM_ISSUE = /^[ulrmyp]:/;

/** Whether a write can set a field to the value its heading's key names. */
export const settable = (key: string): boolean =>
  key !== "all" && !FROM_ISSUE.test(key);

/** The person an assignee lane's key names; undefined for any other lane, and for "No Assignees". */
export function personOf(key: string): number | undefined {
  return key.startsWith("u:") ? id(key.slice(2)) : undefined;
}

/** People put on an item's issue and taken off it, by account id. */
export interface Assign {
  readonly add: readonly number[];
  readonly remove: readonly number[];
}

/** A multi-select's options as one string, as a form carries them: their ids, a comma between. */
export const optionsKey = (ids: readonly string[]): string =>
  ids.length === 0 ? "none" : ids.join(",");

/** A heading's key as the value a write sets; undefined for one no Project write sets. */
export function valueOfKey(key: string): ValueSet["value"] | undefined {
  if (!settable(key)) return undefined;
  if (key === "none") return null;
  if (key.startsWith("t:")) return { text: key.slice(2) };
  if (key.startsWith("d:")) return { date: key.slice(2) };
  if (key.startsWith("n:")) {
    const n = Number(key.slice(2));
    return key.length > 2 && Number.isFinite(n) ? { number: n } : undefined;
  }
  // An option's or an iteration's id: the Domain reads it by the field's kind.
  return key === "" ? undefined : { raw: key };
}

/** The key a value has as a heading: what a write's `before` puts back, as a form carries it. */
export function keyOfValue(v: ValueSet["value"]): string {
  if (v === null) return "none";
  if ("optionId" in v) return v.optionId;
  if ("optionIds" in v) return optionsKey(v.optionIds);
  if ("iterationId" in v) return v.iterationId;
  if ("text" in v) return "t:" + v.text;
  if ("number" in v) return "n:" + String(v.number);
  if ("date" in v) return "d:" + v.date;
  return String(v.raw);
}

/** A field's value on an item, as its heading's key ("none" for none). */
export function keyOn(item: ItemVal, fieldId: number): string {
  const v = item.values.find((x) => x.fieldId === fieldId);
  if (v === undefined) return "none";
  switch (v.kind) {
    case "option":
      return v.optionId;
    case "options":
      return optionsKey(v.optionIds);
    case "iteration":
      return v.iterationId;
    case "text":
      return "t:" + v.text;
    case "number":
      return "n:" + String(v.number);
    case "date":
      return "d:" + v.date;
  }
}

/** A key as a heading names it: an option's name, an iteration's title, "No Status", the value. */
export function keyName(field: FieldVal | undefined, key: string): string {
  if (field === undefined) return key;
  if (key === "none") return "No " + field.name;
  const option = field.options.find((o) => o.id === key);
  if (option !== undefined) return option.name;
  const iteration = field.iteration?.iterations.find((i) => i.id === key);
  if (iteration !== undefined) return iteration.title;
  if (field.dataType === "MULTI_SELECT") {
    const ids = key.split(",");
    return field.options
      .filter((o) => ids.includes(o.id))
      .map((o) => o.name)
      .join(", ");
  }
  if (/^d:\d{4}-\d{2}-\d{2}$/.test(key)) return dayName(key.slice(2));
  return /^[tnd]:/.test(key) ? key.slice(2) : key;
}

/** A date value as people say it: "Dec 17", with the year when it isn't this one ("Jan 4, 2027"). */
export function dayName(iso: string, now: Date = new Date()): string {
  const day = new Date(iso + "T00:00:00Z");
  const sameYear = day.getUTCFullYear() === now.getUTCFullYear();
  return day.toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** An item's title: its issue's or pull request's, or a draft's own; a redacted item says it's one. */
export const itemTitle = (item: ItemVal): string =>
  item.content.type === "DraftIssue"
    ? item.content.draft.title
    : item.content.type === "Redacted"
      ? "Redacted item"
      : item.content.facts.title;

// ---- A posted form.

const ID = /^[1-9]\d{0,15}$/;
const id = (s: string): number | undefined =>
  ID.test(s) ? Number(s) : undefined;

/** `<fieldId>:<key>`: a key may hold ":" (a text value's), a field id doesn't. */
export function keySetOf(s: string): KeySet | undefined {
  const at = s.indexOf(":");
  if (at < 0) return undefined;
  const fieldId = id(s.slice(0, at));
  const key = s.slice(at + 1);
  return fieldId === undefined || key === "" ? undefined : { fieldId, key };
}

export const keySetText = (k: KeySet): string =>
  String(k.fieldId) + ":" + k.key;

/** Where a move puts the item in the Project's one order; undefined keeps its place. */
export type Place =
  | { readonly at: "top" }
  | { readonly at: "bottom"; readonly after: number }
  | { readonly at: "after"; readonly after: number };

export interface MoveForm {
  readonly op: "move";
  readonly item: number;
  readonly expect: number | undefined;
  readonly place: Place | undefined;
  /** The values it sets: the column's and the lane's, or Undo's. */
  readonly values: readonly KeySet[];
  /** A drop in another person's lane, or its Undo: who its issue is assigned to changes. */
  readonly assign: Assign | undefined;
  /** Undo of a move that closed its issue: when it did, to reopen it. */
  readonly reopen: number | undefined;
  /** Undo's: the values the move set, which the item must still hold (in place of `expect`). */
  readonly holds: readonly KeySet[];
  /** The board's column field, which the outcome names the item's place by. */
  readonly field: number | undefined;
  readonly undo: boolean;
  /** Sent again after an answer was lost (ProjectDrag's Try again): the first may have landed. */
  readonly again: boolean;
}

/** One field's value as `op=set` posts it: `value:<fieldId>=<value>`, read by the field's kind; null clears it. */
export interface RawSet {
  readonly fieldId: number;
  readonly raw: string | null;
}

/**
 * `op=set`, as RoadmapLayout and a table's cell post it: one `value:<fieldId>` per
 * field (a date YYYY-MM-DD, an option's or iteration's id, a number, text; empty clears it), and
 * `clear=1` to clear every field the form names. A form that shows several fields may say what each
 * held as it was drawn, `was:<fieldId>`: a value posted unchanged is left out, so the write and its
 * outcome name only what the person changed (unless nothing changed, when every value stays). A
 * multi-select's options come as `pick:<fieldId>`, one for each, and an empty one so that none clears it.
 * What they held is also what the write is checked against, in place of `expect`: another field of the
 * item changed since, by anyone, is no reason to refuse this one.
 */
export interface SetForm {
  readonly op: "set";
  readonly item: number;
  readonly expect: number | undefined;
  readonly values: readonly RawSet[];
  /** What each of `values` held as the form was drawn; empty where it doesn't say so of every one. */
  readonly was: readonly RawSet[];
  /** As MoveForm's. */
  readonly again: boolean;
}

/** An issue or pull request named in Add item: `owner/repo#12`, or its address pasted. */
export interface ItemRef {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

const NAME = "[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})";
const REF = new RegExp(`^(${NAME})/(${NAME})#([1-9]\\d{0,9})$`);
const ADDRESS = new RegExp(
  `^https?://[^/\\s]+/(${NAME})/(${NAME})/(?:issues|pull)/([1-9]\\d{0,9})(?:[/?#].*)?$`,
);

/** What Add item's text names: an issue or pull request (`owner/repo#12`, or its address), else undefined (a draft's title). */
export function itemRefOf(text: string): ItemRef | undefined {
  const m = REF.exec(text) ?? ADDRESS.exec(text);
  if (m === null) return undefined;
  return { owner: m[1] ?? "", repo: m[2] ?? "", number: Number(m[3]) };
}

/** Add item's `#` picker (lib/projects/pick.ts): `#name`, `#owner/name`. */
const PICK_REPOS = new RegExp(`^#(?:(${NAME})/)?([A-Za-z0-9._-]{0,100})$`);
/** And a repository's issues: `owner/repo#words`, or `#12`. */
const PICK_ISSUES = new RegExp(`^(${NAME})/(${NAME})#(.{0,256})$`);

/** What Add item's text asks the picker for; undefined when it's a draft's title. */
export type PickAsk =
  | {
      readonly kind: "repos";
      readonly owner: string | null;
      readonly words: string;
    }
  | {
      readonly kind: "issues";
      readonly owner: string;
      readonly repo: string;
      /** Words a title holds; "" for the most recently updated. */
      readonly words: string;
      /** Asked for by number. */
      readonly number: number | null;
    };

/** What `text` asks the picker for: `#name`, `#owner/name`, or `owner/repo#words` (or `#12`). */
export function pickAskOf(text: string): PickAsk | undefined {
  const r = PICK_REPOS.exec(text);
  if (r !== null)
    return { kind: "repos", owner: r[1] ?? null, words: r[2] ?? "" };
  const i = PICK_ISSUES.exec(text);
  if (i === null) return undefined;
  const words = (i[3] ?? "").trim();
  const n = /^[1-9]\d{0,9}$/.test(words) ? Number(words) : null;
  return {
    kind: "issues",
    owner: i[1] ?? "",
    repo: i[2] ?? "",
    words: n === null ? words : "",
    number: n,
  };
}

/** Adding an item: an issue or pull request it names (itemRefOf), else a draft by its title. */
export interface AddForm {
  readonly op: "add";
  readonly what: { readonly draft: string } | { readonly ref: ItemRef };
  /** Preset to the column and lane it was added in. */
  readonly values: readonly KeySet[];
  readonly field: number | undefined;
}

/**
 * New date fields, as a roadmap with none offers them (GitHub's Date fields › New field): a start and
 * a target together, since a bar needs both to be dragged, or one when the other is left empty. The
 * roadmap then uses them (projects-grid.ts datesGuessed), so the next step is giving an item dates.
 */
export interface FieldForm {
  readonly op: "field";
  /** One or two names, each once. */
  readonly names: readonly string[];
}

/**
 * A view's own writes (GitHub's view tabs and view menu), each through the Project's views:
 * `view-new` a view of a layout, named "View <n>" as GitHub names one; `view-save` the address's
 * unsaved changes into this view; `view-copy` this view, with the address's changes, as a new one by
 * `name` (Save as a new view, Duplicate); `view-rename`; `view-delete`; `view-move`, which puts view
 * `view` after view `after`, or first for 0.
 */
export type ViewForm =
  | { readonly op: "view-new"; readonly layout: ViewLayout }
  | { readonly op: "view-save" }
  | {
      readonly op: "view-copy";
      readonly name: string;
      readonly changes: boolean;
    }
  | { readonly op: "view-rename"; readonly name: string }
  | { readonly op: "view-delete" }
  | {
      readonly op: "view-move";
      readonly view: number;
      /** The view it goes after; null for first. */
      readonly after: number | null;
    }
  | ColumnForm
  | OptionForm
  | NewColumnForm
  | ColumnWholeForm;

/** A board column's limit (null for none), or whether the view hides it: the column `key` of the field `fieldId`. */
export interface ColumnForm {
  readonly op: "view-column";
  readonly fieldId: number;
  readonly key: string;
  /** What the board calls it, for the outcome to say. */
  readonly name: string;
  readonly set:
    | { readonly limit: number | null }
    | { readonly hidden: boolean };
}

/** A column's own details: its option's name, color and description, in every view of the Project. */
export interface OptionForm {
  readonly op: "view-option";
  readonly fieldId: number;
  readonly key: string;
  readonly name: string;
  readonly color: OptionColor;
  readonly description: string;
}

/** A new column: a new option of the board's single select field, at its end, in every view of the Project. */
export interface NewColumnForm {
  readonly op: "view-column-new";
  readonly fieldId: number;
  readonly name: string;
  readonly color: OptionColor;
  readonly description: string;
}

/**
 * A column's menu acting on the whole column: `view-column-delete` deletes its option from the field,
 * in every view; `view-column-archive` archives the items the view shows in it (GitHub's "Archive all").
 */
export type ColumnWholeForm =
  | ColumnWhole<"view-column-delete">
  | ColumnWhole<"view-column-archive">;
interface ColumnWhole<Op extends string> {
  readonly op: Op;
  readonly fieldId: number;
  readonly key: string;
  /** What the board calls it, for the outcome to say. */
  readonly name: string;
}

/** An option's colors, in the order a form offers them (projects.ts COLORS; this file imports types only). */
export const OPTION_COLORS: readonly OptionColor[] = [
  "GRAY",
  "BLUE",
  "GREEN",
  "YELLOW",
  "ORANGE",
  "RED",
  "PINK",
  "PURPLE",
];
/** The highest limit a column takes (projects-ops.ts MAX_COLUMN_LIMIT). */
export const MAX_COLUMN_LIMIT = 1000;
/** The longest name and description the form gives an option. */
export const MAX_OPTION_NAME = 100;
export const MAX_OPTION_DESCRIPTION = 256;

/** One cell of a paste: what it takes, and what the page showed it holding; null for nothing. */
export interface PasteSet {
  readonly item: number;
  readonly raw: string | null;
  readonly was: string | null;
  /** Undo's, for an issue the paste closed: when it did, to reopen it. */
  readonly reopen: number | null;
  /** Several cards dragged together: the item this one goes just after, null for the top; undefined leaves its place. */
  readonly after: number | null | undefined;
}

/**
 * `op=paste`: one field's value on many items in one write, a table's paste or clear (and its Undo,
 * `undo=1`). `field`, then for each cell in order: `cell` its item, `raw` what it takes as `op=set`
 * posts it (empty clears it; one `raw` alone is every cell's), `was` what it held as drawn, and for Undo `reopen`. A cell that holds
 * something else by now is left alone. Each item at most once, at most MAX_PASTE. Several cards dragged
 * together are the same write, with `after` for each: the item it goes just after, empty for the top.
 */
export interface PasteForm {
  readonly op: "paste";
  readonly fieldId: number;
  readonly sets: readonly PasteSet[];
  readonly undo: boolean;
  /** One value for several cards, as a group's "Move items to…" or a chosen card's menu posts: said as a move. */
  readonly moved: boolean;
}

/** The most cells one paste sets (projects.ts MAX_PASTE; this file imports types only). */
export const MAX_PASTE = 50;

/** Items archived (`op=archive`, one `item` each), or brought back (`op=restore`), in one write. */
export interface ArchiveForm {
  readonly op: "archive" | "restore";
  readonly items: readonly number[];
}

/**
 * GitHub's "Add item from repository": several of one repository's issues and pull requests at once
 * (the Project's POST /items/batch), with the column's or group's values the page was opened from.
 */
export interface AddBatchForm {
  readonly op: "add-batch";
  readonly owner: string;
  readonly repo: string;
  /** Each once, at most MAX_ADD_BATCH. */
  readonly numbers: readonly number[];
  readonly values: readonly KeySet[];
}

/** The most one "Add selected items" adds: the Project's batch (projects.ts MAX_BATCH_ADD). */
export const MAX_ADD_BATCH = 50;

/** One item deleted from the Project: an issue or a pull request stays in its repository, a draft is gone. */
export interface DeleteForm {
  readonly op: "delete";
  readonly item: number;
}

/** Check the next owners of the Project's items' repositories, for the items not checked yet. */
export interface CheckOwnersForm {
  readonly op: "check-owners";
}

export type WriteForm =
  | CheckOwnersForm
  | MoveForm
  | SetForm
  | AddForm
  | AddBatchForm
  | FieldForm
  | ArchiveForm
  | PasteForm
  | DeleteForm
  | ViewForm;

export const isViewForm = (f: WriteForm): f is ViewForm =>
  f.op.startsWith("view-");

/** The most values one form sets: a column and a lane, or a roadmap bar's two ends. */
const MAX_VALUES = 8;
/** The most people an issue is assigned to. */
const MAX_ASSIGNED = 10;
/** The most items one write archives or brings back (projects.ts MAX_PAGE; this file imports types only). */
const MAX_ARCHIVED = 100;
/** The longest view name, the Project's own (projects.ts MAX_VIEW_NAME; this file imports types only). */
const MAX_VIEW_NAME = 256;
/** The longest field name a form gives. */
const MAX_FIELD_NAME = 100;
/** The fields one form makes: a roadmap's start and its target, a write each. */
const MAX_NEW_FIELDS = 2;
/** GitHub's longest draft title. */
const MAX_TITLE = 256;

/**
 * Who a move's form assigns: from one person's lane to another's, or to or from "No Assignees"
 * (`laneWas`, `lane`); or Undo's `assign` and `unassign`, an account id each.
 */
function assignOf(
  get: (k: string) => string,
  all: (k: string) => string[],
): Assign | undefined {
  const ids = (k: string): number[] =>
    all(k)
      .slice(0, MAX_ASSIGNED)
      .flatMap((x) => id(x) ?? []);
  const lane = (k: string): number[] => [personOf(get(k)) ?? []].flat();
  // The menu posts `laneWas` whatever it moves: only a lane chosen changes who it's assigned to.
  const chosen = get("lane") !== "";
  const add = chosen ? lane("lane") : ids("assign");
  const remove = chosen ? lane("laneWas") : ids("unassign");
  return add.length === 0 && remove.length === 0 ? undefined : { add, remove };
}

/** The pairs a form names: `v=<fieldId>:<key>`, `field`+`to` (the column), `laneField`+`lane`. */
function keySetsOf(
  get: (k: string) => string,
  all: (k: string) => string[],
): KeySet[] | undefined {
  const out: KeySet[] = [];
  for (const v of all("v")) {
    const k = keySetOf(v);
    if (k === undefined) return undefined;
    out.push(k);
  }
  for (const [f, k] of [
    ["field", "to"],
    ["laneField", "lane"],
  ] as const) {
    const key = get(k);
    if (key === "") continue;
    // A person's lane isn't a field's value (assignOf).
    if (
      k === "lane" &&
      (personOf(key) ?? personOf(get("laneWas"))) !== undefined
    )
      continue;
    const fieldId = id(get(f));
    if (fieldId === undefined) return undefined;
    out.push({ fieldId, key });
  }
  if (out.length > MAX_VALUES) return undefined;
  // One value per field: the last a form names wins, as a form's own order says.
  return [...new Map(out.map((k) => [k.fieldId, k])).values()];
}

type ColumnOp =
  | "view-column"
  | "view-option"
  | "view-column-new"
  | ColumnWholeForm["op"];
const COLUMN_OPS: readonly ColumnOp[] = [
  "view-column",
  "view-option",
  "view-column-new",
  "view-column-delete",
  "view-column-archive",
];

/** A board column's write, as its menu posts it. */
function columnFormOf(
  op: ColumnOp,
  get: (k: string) => string,
): ViewForm | { readonly bad: string } {
  const fieldId = id(get("field"));
  const key = get("key");
  if (fieldId === undefined || (key === "" && op !== "view-column-new"))
    return { bad: "the form names no column" };
  if (op === "view-option" || op === "view-column-new") {
    const name = get("name").trim();
    const description = get("description").trim();
    const color = OPTION_COLORS.find((c) => c === get("color"));
    if (name === "") return { bad: "a column needs a name" };
    if (name.length > MAX_OPTION_NAME)
      return {
        bad: `a column's name is at most ${MAX_OPTION_NAME} characters`,
      };
    if (description.length > MAX_OPTION_DESCRIPTION)
      return {
        bad: `a column's description is at most ${MAX_OPTION_DESCRIPTION} characters`,
      };
    if (color === undefined) return { bad: "choose one of the colors" };
    return op === "view-column-new"
      ? { op, fieldId, name, color, description }
      : { op, fieldId, key, name, color, description };
  }
  const called = get("name").trim().slice(0, MAX_OPTION_NAME);
  const name = called === "" ? "That column" : called;
  if (op === "view-column-delete" || op === "view-column-archive")
    return { op, fieldId, key, name };
  const hidden = get("hidden");
  if (hidden !== "")
    return { op, fieldId, key, name, set: { hidden: hidden === "1" } };
  const raw = get("limit").trim();
  const limit = raw === "" ? null : Number(raw);
  if (
    limit !== null &&
    !(Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_COLUMN_LIMIT)
  )
    return { bad: `a limit is a whole number from 1 to ${MAX_COLUMN_LIMIT}` };
  return { op, fieldId, key, name, set: { limit } };
}

/** A view's write, as its form posts it. */
function viewFormOf(
  op: string,
  get: (k: string) => string,
): ViewForm | { readonly bad: string } {
  if (op === "view-save" || op === "view-delete") return { op };
  if (op === "view-move") {
    const NUMBER = /^(0|[1-9]\d{0,9})$/;
    const view = get("view");
    const after = get("after");
    if (
      !NUMBER.test(view) ||
      view === "0" ||
      !NUMBER.test(after) ||
      view === after
    )
      return { bad: "a move names a view and the one it goes after" };
    return {
      op,
      view: Number(view),
      after: after === "0" ? null : Number(after),
    };
  }
  const column = COLUMN_OPS.find((o) => o === op);
  if (column !== undefined) return columnFormOf(column, get);
  if (op === "view-new") {
    const layout = get("layout");
    return layout === "table" || layout === "board" || layout === "roadmap"
      ? { op, layout }
      : { bad: "a view's layout is a table, a board or a roadmap" };
  }
  const name = get("name").trim();
  if (name === "") return { bad: "a view needs a name" };
  if (name.length > MAX_VIEW_NAME)
    return { bad: `a view's name is at most ${MAX_VIEW_NAME} characters` };
  if (op === "view-rename") return { op, name };
  if (op === "view-copy") return { op, name, changes: get("changes") === "1" };
  return { bad: "the form names no write" };
}

/** The items a form names, each once; a reason when it names none, or more than one write takes. */
export function archiveFormOf(
  op: ArchiveForm["op"],
  named: readonly string[],
): ArchiveForm | { readonly bad: string } {
  const items = [...new Set(named.map(id))].filter((n) => n !== undefined);
  if (items.length === 0) return { bad: "choose an item first" };
  if (items.length > MAX_ARCHIVED)
    return { bad: `choose at most ${MAX_ARCHIVED} items at a time` };
  return { op, items };
}

/** A PasteSet's place as a form carries it: "-" leaves it, empty is the top. */
export const placeText = (after: number | null | undefined): string =>
  after === undefined ? "-" : String(after ?? "");

/** A paste's cells, each with what it takes and held; a reason when they don't pair, or there are too many. */
export function pasteFormOf(
  fieldId: number | undefined,
  named: {
    readonly cells: readonly string[];
    readonly raws: readonly string[];
    readonly was: readonly string[];
    /** None, or one a cell. */
    readonly reopens: readonly string[];
    /** None, or one a cell: "-" leaves that one's place. */
    readonly afters: readonly string[];
  },
  undo: boolean,
): PasteForm | { readonly bad: string } {
  const { cells, raws, was, reopens, afters } = named;
  if (fieldId === undefined) return { bad: "the form names no field" };
  if (cells.length === 0) return { bad: "choose a cell first" };
  // One value for every cell (a group's "Move items to…"); otherwise one each.
  const one = raws.length === 1;
  if (
    (cells.length !== raws.length && !one) ||
    cells.length !== was.length ||
    (reopens.length !== 0 && cells.length !== reopens.length) ||
    (afters.length !== 0 && cells.length !== afters.length)
  )
    return { bad: "the form's cells and values don't pair" };
  if (cells.length > MAX_PASTE)
    return { bad: `paste into at most ${MAX_PASTE} cells at a time` };
  const sets: PasteSet[] = [];
  for (const [i, c] of cells.entries()) {
    const item = id(c);
    if (item === undefined) return { bad: "the form's cells aren't items" };
    const raw = ((one ? raws[0] : raws[i]) ?? "").trim();
    const held = was[i] ?? "";
    const place = afters[i] ?? "-";
    const after = place === "-" ? undefined : place === "" ? null : id(place);
    if (after === undefined && place !== "-")
      return { bad: "the form's places aren't items" };
    sets.push({
      item,
      raw: raw === "" ? null : raw,
      was: held === "" ? null : held,
      reopen: id(reopens[i] ?? "") ?? null,
      after,
    });
  }
  if (new Set(sets.map((x) => x.item)).size !== sets.length)
    return { bad: "the form names a cell twice" };
  return { op: "paste", fieldId, sets, undo, moved: one && cells.length > 1 };
}

/** A posted write, or a reason it can't be read (a form this page never draws). */
export function writeFormOf(
  form: FormData,
): WriteForm | { readonly bad: string } {
  const get = (k: string): string => {
    const v = form.get(k);
    return typeof v === "string" ? v : "";
  };
  const all = (k: string): string[] =>
    form.getAll(k).filter((v): v is string => typeof v === "string");
  const op = get("op");
  if (op === "check-owners") return { op };
  const values = keySetsOf(get, all);
  if (values === undefined)
    return { bad: "the form's values aren't ones this page sets" };
  const field = id(get("field"));
  if (op.startsWith("view-")) return viewFormOf(op, get);
  if (op === "field") {
    const names = all("name")
      .map((n) => n.trim())
      .filter((n) => n !== "");
    if (names.length === 0) return { bad: "a field needs a name" };
    if (names.length > MAX_NEW_FIELDS)
      return { bad: "a roadmap takes a start and a target field" };
    if (names.some((n) => n.length > MAX_FIELD_NAME))
      return { bad: `a field's name is at most ${MAX_FIELD_NAME} characters` };
    if (new Set(names.map((n) => n.toLowerCase())).size < names.length)
      return { bad: "the two fields need different names" };
    return { op, names };
  }
  if (op === "add-batch") {
    const m = new RegExp(`^(${NAME})/(${NAME})$`).exec(get("repo").trim());
    if (m === null) return { bad: "name the repository as owner/name" };
    const raw = all("n");
    if (raw.length === 0)
      return { bad: "choose an issue or pull request to add" };
    const numbers = [...new Set(raw.map((n) => id(n)))];
    if (numbers.some((n) => n === undefined))
      return { bad: "the form's issues aren't numbers" };
    if (numbers.length > MAX_ADD_BATCH)
      return { bad: `add at most ${MAX_ADD_BATCH} at a time` };
    return {
      op,
      owner: m[1] ?? "",
      repo: m[2] ?? "",
      numbers: numbers.filter((n): n is number => n !== undefined),
      values,
    };
  }
  if (op === "add") {
    const title = get("title").trim();
    if (title === "") return { bad: "a draft needs a title" };
    if (title.length > MAX_TITLE)
      return { bad: `a title is at most ${MAX_TITLE} characters` };
    const ref = itemRefOf(title);
    return {
      op,
      what: ref === undefined ? { draft: title } : { ref },
      values,
      field,
    };
  }
  if (op === "archive" || op === "restore")
    return archiveFormOf(op, all("item"));
  if (op === "paste")
    return pasteFormOf(
      field,
      {
        cells: all("cell"),
        raws: all("raw"),
        was: all("was"),
        reopens: all("reopen"),
        afters: all("after"),
      },
      get("undo") === "1",
    );
  const item = id(get("item"));
  if (item === undefined) return { bad: "the form names no item" };
  if (op === "delete") return { op, item };
  const expectRaw = get("expect");
  const expect = expectRaw === "" ? undefined : id(expectRaw);
  if (expectRaw !== "" && expect === undefined)
    return { bad: "the form's expect isn't a time" };
  if (op === "set") {
    const clear = get("clear") === "1";
    const sets: RawSet[] = [];
    for (const [k, v] of form.entries()) {
      if (!k.startsWith("value:") || typeof v !== "string") continue;
      const fieldId = id(k.slice("value:".length));
      if (fieldId === undefined)
        return { bad: "the form's values aren't fields" };
      const raw = v.trim();
      sets.push({ fieldId, raw: clear || raw === "" ? null : raw });
    }
    // A multi-select's boxes: `pick:<fieldId>` for each one checked, and an empty one always.
    const picks = new Set(
      [...form.keys()].filter((k) => k.startsWith("pick:")),
    );
    for (const k of picks) {
      const fieldId = id(k.slice("pick:".length));
      if (fieldId === undefined)
        return { bad: "the form's values aren't fields" };
      const raw = form
        .getAll(k)
        .flatMap((v) => (typeof v === "string" && v !== "" ? [v] : []))
        .join(",");
      sets.push({ fieldId, raw: clear || raw === "" ? null : raw });
    }
    if (sets.length === 0) return { bad: "the form sets nothing" };
    const was = (fieldId: number): string | undefined => {
      const w = form.get(`was:${fieldId}`);
      return typeof w === "string" ? w : undefined;
    };
    const changed = clear
      ? sets
      : sets.filter((x) => was(x.fieldId)?.trim() !== (x.raw ?? ""));
    if (changed.length > 0 && changed.length < sets.length)
      sets.splice(0, sets.length, ...changed);
    if (sets.length > MAX_VALUES)
      return { bad: "the form sets too many values" };
    const values = [...new Map(sets.map((x) => [x.fieldId, x])).values()];
    const held = values.flatMap(({ fieldId }) => {
      const w = was(fieldId);
      return w === undefined ? [] : [{ fieldId, raw: w === "" ? null : w }];
    });
    return {
      op,
      item,
      expect,
      values,
      was: held.length === values.length ? held : [],
      again: get("again") === "1",
    };
  }
  if (op !== "move") return { bad: "the form names no write" };
  let place: Place | undefined;
  if (form.has("bottom")) {
    const after = id(get("bottom"));
    if (after === undefined) return { bad: "the form's bottom isn't an item" };
    place = { at: "bottom", after };
  } else if (form.has("after")) {
    const raw = get("after");
    const after = raw === "" ? undefined : id(raw);
    if (raw !== "" && after === undefined)
      return { bad: "the form's after isn't an item" };
    place = after === undefined ? { at: "top" } : { at: "after", after };
  }
  if (place !== undefined && place.at !== "top" && place.after === item)
    place = undefined;
  const assign = assignOf(get, all);
  if (place === undefined && values.length === 0 && assign === undefined)
    return { bad: "the form doesn't say where to" };
  return {
    op,
    item,
    expect,
    place,
    values,
    assign,
    reopen: id(get("reopen")),
    holds: all("hold").flatMap((h) => keySetOf(h) ?? []),
    field,
    undo: get("undo") === "1",
    again: get("again") === "1",
  };
}

// ---- The outcome, as the redirect's address carries it back to the page.

/** What Undo posts: the place and values the item had before the move. */
export interface UndoState {
  /** The item it came after; null at the top. */
  readonly after: number | null;
  /** The item's updatedAt after the move: Undo's own `expect`. */
  readonly expect: number;
  readonly values: readonly KeySet[];
  /** The people it puts back, and those it takes off again; undefined when the move assigned no one. */
  readonly assign: Assign | undefined;
  /** When the move closed the issue, for Undo to reopen it; undefined when it closed none. */
  readonly reopen: number | undefined;
  /** The values the move set: Undo goes ahead while the item still holds them. */
  readonly holds: readonly KeySet[];
}

/**
 * `conflict`: someone changed the item since the page was drawn. `stood`: the same, for a write sent
 * again after its first answer was lost, when the first may be what changed it.
 */
export type OutcomeKind =
  | "moved"
  | "set"
  | "added"
  | "archived"
  | "restored"
  | "deleted"
  | "view"
  | "conflict"
  | "stood"
  | "checked"
  | "refused";

/** What someone typed that wasn't saved, beside what the item holds now, which saving it replaces. */
export interface Yours {
  /** In words: "Dec 18", or "Start Dec 18, Target Jan 4" for several. */
  readonly said: string;
  readonly sets: readonly {
    readonly fieldId: number;
    readonly raw: string;
    /** What it holds now: "" for nothing. */
    readonly was: string;
  }[];
}

export interface Outcome {
  readonly kind: OutcomeKind;
  /** The item it's about, marked on the board; undefined when there's none to mark. */
  readonly item: number | undefined;
  /** What happened, in a sentence. */
  readonly said: string;
  readonly undo: UndoState | undefined;
  /** The items it archived, which its own Undo brings back. */
  readonly archived?: readonly number[];
  /** A set refused for someone's change since: what was typed, for its own button to save after all. */
  readonly yours?: Yours | undefined;
  /** A paste's: what each cell held before, which its own Undo puts back (`op=paste`, `undo=1`). */
  readonly pasted?: Omit<PasteForm, "undo" | "moved"> | undefined;
}

/**
 * The address's parameter that carries the outcome, whole: `done`, which githost's redirect stamps
 * (lib/flash.ts), so no link from elsewhere can put words or an Undo on the page.
 */
export const OUTCOME_KEY = "done";

const KINDS: readonly OutcomeKind[] = [
  "moved",
  "set",
  "added",
  "archived",
  "restored",
  "deleted",
  "view",
  "conflict",
  "stood",
  "checked",
  "refused",
];
const MAX_SAID = 400;

/** The outcome as the redirect's `done` value: its own small query, `k=moved&item=…&said=…`. */
export function outcomeParam(o: Outcome): string {
  const p = new URLSearchParams({ k: o.kind, said: o.said.slice(0, MAX_SAID) });
  if (o.item !== undefined) p.set("item", String(o.item));
  if (o.archived !== undefined) p.set("ar", o.archived.join("."));
  if (o.yours !== undefined) {
    p.set("ys", o.yours.said);
    for (const x of o.yours.sets) {
      p.append("yf", String(x.fieldId));
      p.append("yr", x.raw);
      p.append("yw", x.was);
    }
  }
  if (o.pasted !== undefined) {
    p.set("pf", String(o.pasted.fieldId));
    for (const x of o.pasted.sets) {
      p.append("pc", String(x.item));
      p.append("pr", x.raw ?? "");
      p.append("pw", x.was ?? "");
    }
    if (o.pasted.sets.some((x) => x.reopen !== null))
      for (const x of o.pasted.sets) p.append("px", String(x.reopen ?? ""));
    if (o.pasted.sets.some((x) => x.after !== undefined))
      for (const x of o.pasted.sets) p.append("pa", placeText(x.after));
  }
  if (o.undo !== undefined) {
    p.set("ua", o.undo.after === null ? "" : String(o.undo.after));
    p.set("ue", String(o.undo.expect));
    for (const v of o.undo.values) p.append("uv", keySetText(v));
    for (const a of o.undo.assign?.add ?? []) p.append("up", String(a));
    for (const a of o.undo.assign?.remove ?? []) p.append("ur", String(a));
    if (o.undo.reopen !== undefined) p.set("uo", String(o.undo.reopen));
    for (const h of o.undo.holds) p.append("uh", keySetText(h));
  }
  return p.toString();
}

/** The outcome an address carries; undefined for none, or one this page didn't write. */
export function outcomeOf(url: URLSearchParams): Outcome | undefined {
  const done = url.get(OUTCOME_KEY);
  if (done === null || done === "") return undefined;
  const q = new URLSearchParams(done);
  const kind = KINDS.find((k) => k === q.get("k"));
  const said = q.get("said") ?? "";
  if (kind === undefined || said === "" || said.length > MAX_SAID)
    return undefined;
  const item = id(q.get("item") ?? "");
  const ua = q.get("ua");
  // The item it came after: null at the top; undefined when the address names none (no Undo).
  const after = ua === null ? undefined : ua === "" ? null : id(ua);
  const expect = id(q.get("ue") ?? "");
  const values = q.getAll("uv").map(keySetOf);
  const add = q.getAll("up").flatMap((x) => id(x) ?? []);
  const remove = q.getAll("ur").flatMap((x) => id(x) ?? []);
  const assign =
    add.length === 0 && remove.length === 0 ? undefined : { add, remove };
  const undo =
    kind === "moved" &&
    item !== undefined &&
    after !== undefined &&
    expect !== undefined &&
    values.every((v) => v !== undefined)
      ? {
          after,
          expect,
          values,
          assign,
          reopen: id(q.get("uo") ?? ""),
          holds: q.getAll("uh").flatMap((h) => keySetOf(h) ?? []),
        }
      : undefined;
  const named = archiveFormOf("restore", (q.get("ar") ?? "").split("."));
  if (kind === "archived" && !("bad" in named))
    return { kind, item, said, undo, archived: named.items };
  const [raws, held] = [q.getAll("yr"), q.getAll("yw")];
  const sets = q.getAll("yf").flatMap((f, i) => {
    const fieldId = id(f);
    const [raw, was] = [raws[i], held[i]];
    return fieldId === undefined || raw === undefined || was === undefined
      ? []
      : [{ fieldId, raw, was }];
  });
  if (kind === "conflict" && item !== undefined && sets.length > 0)
    return { kind, item, said, undo, yours: { said: q.get("ys") ?? "", sets } };
  const pasted = pasteFormOf(
    id(q.get("pf") ?? ""),
    {
      cells: q.getAll("pc"),
      raws: q.getAll("pr"),
      was: q.getAll("pw"),
      reopens: q.getAll("px"),
      afters: q.getAll("pa"),
    },
    true,
  );
  return kind === "set" && !("bad" in pasted)
    ? {
        kind,
        item,
        said,
        undo,
        pasted: { op: "paste", fieldId: pasted.fieldId, sets: pasted.sets },
      }
    : { kind, item, said, undo };
}
