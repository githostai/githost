// What a view's filter says a new item's values are, as GitHub fills them: an item added to a view
// filtered by `status:Todo iteration:@current` starts in Todo and the current iteration, so it shows
// in the view it was added to. Only a qualifier that names one value of one of the Project's own
// fields fills anything: a negation, a list of choices, a range, a comparison or a wildcard says
// what an item may be, not what it is. A field named twice fills nothing. The view's column or lane
// is more particular than its filter, so where both name a field the column's value is kept.
//
// The filter is read by the Project's own parser (projects-filter.ts `parse`), so a qualifier means
// here what it means to the view; this file only decides which of its terms say one value.

import type { FieldVal } from "@githost/repo/projects";
import { dateValue } from "../format.ts";
import type { KeySet } from "./moves.ts";

/** A filter's term, as projects-filter.ts `parse` answers it. */
export type FilterTerm =
  | { readonly kind: "word"; readonly word: string; readonly negate: boolean }
  | {
      readonly kind: "qualifier";
      readonly name: string;
      readonly raw: string;
      readonly values: readonly string[];
      readonly negate: boolean;
    };

type Fillable = Pick<
  FieldVal,
  "fieldId" | "name" | "dataType" | "options" | "iteration"
>;

const lc = (s: string): string => s.toLowerCase();

/** The field a qualifier names: case aside, a hyphen for a space (projects-filter.ts fieldNamed). */
function named(
  fields: readonly Fillable[],
  name: string,
): Fillable | undefined {
  const want = name.replace(/-/g, " ");
  return fields.find(
    (f) => lc(f.name) === name || lc(f.name).replace(/-/g, " ") === want,
  );
}

const DAY = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Today in the reader's zone, as a date field holds it: the day the Project's filter means too. */
const dayOf = (now: number): string => dateValue(now);

/** The iteration `@current`, `@next` or `@previous` names today, or one by its title. */
function iterationOf(f: Fillable, v: string, now: number): string | undefined {
  const all = [...(f.iteration?.iterations ?? [])].sort((a, b) =>
    a.startDate.localeCompare(b.startDate),
  );
  const word = /^@(current|next|previous)$/.exec(lc(v))?.[1];
  if (word === undefined) return all.find((i) => lc(i.title) === lc(v))?.id;
  const today = Date.parse(dayOf(now));
  const at = all.findIndex((i) => {
    const start = Date.parse(i.startDate);
    return start <= today && today < start + i.duration * DAY;
  });
  if (at < 0) return undefined;
  return all[at + (word === "next" ? 1 : word === "previous" ? -1 : 0)]?.id;
}

/** One value of one field, as a heading's key; undefined where the value says no one thing. */
function keyFor(f: Fillable, v: string, now: number): string | undefined {
  if (v === "" || v.includes("*") || v.includes("..") || /^[<>]=?/.test(v))
    return undefined;
  switch (f.dataType) {
    case "SINGLE_SELECT":
      return f.options.find((o) => lc(o.name) === lc(v))?.id;
    case "ITERATION":
      return iterationOf(f, v, now);
    case "NUMBER": {
      const n = Number(v);
      return Number.isFinite(n) ? "n:" + String(n) : undefined;
    }
    case "DATE": {
      const day = lc(v) === "@today" ? dayOf(now) : v;
      return ISO_DAY.test(day) && !Number.isNaN(Date.parse(day))
        ? "d:" + day
        : undefined;
    }
    case "TEXT":
      return v.startsWith("@") ? undefined : "t:" + v;
    default:
      return undefined;
  }
}

/**
 * The values a filter gives a new item, by field; `kept` are the column's and lane's, which win.
 *
 * @example fillsOf(parse("status:Todo -label:bug"), fields, [], Date.now()) // [{ fieldId: 3, key: "f75ad846" }]
 */
export function fillsOf(
  terms: readonly FilterTerm[],
  fields: readonly Fillable[],
  kept: readonly KeySet[],
  now: number,
): KeySet[] {
  const seen = new Map<number, number>();
  const found: KeySet[] = [];
  for (const t of terms) {
    if (t.kind !== "qualifier") continue;
    const f = named(fields, t.name);
    if (f === undefined) continue;
    seen.set(f.fieldId, (seen.get(f.fieldId) ?? 0) + 1);
    if (t.negate || t.values.length !== 1) continue;
    const key = keyFor(f, t.values[0] ?? "", now);
    if (key !== undefined) found.push({ fieldId: f.fieldId, key });
  }
  return found.filter(
    (k) =>
      seen.get(k.fieldId) === 1 && !kept.some((c) => c.fieldId === k.fieldId),
  );
}
