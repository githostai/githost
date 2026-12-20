// What the filter box suggests as a person types (GitHub's Projects filter bar): qualifiers while a
// word has no colon, then the values the qualifier takes: a select's options, an iteration's titles
// and keywords, `is:` and `reason:` values, field names after `has:` and `no:`. It reads only the
// Project's fields, which the page already holds (≤ 50 fields, ≤ 50 options each, the iterations'
// kept window), so it asks nothing of the server. The repository's own projects-filter.ts is what
// the words mean; this only offers them.
import type { FieldVal, OptionColor } from "@githost/repo/projects";

/** A field as the box needs it: its qualifier and the values it offers. */
interface SuggestField {
  /** How the filter names it: lowercase, spaces as hyphens (`target-date`). */
  readonly qualifier: string;
  /** The field's name as the Project shows it. */
  readonly name: string;
  /** What it offers after its colon, in order. */
  readonly values: readonly string[];
  /** A select's options' colors, by name, for the dot beside each as the table draws it. */
  readonly colors: Readonly<Record<string, OptionColor>>;
}

/** One suggestion: what the list shows, what replaces the word being typed, and a short note. */
interface Suggestion {
  readonly label: string;
  readonly insert: string;
  readonly note: string;
  /** A select option's color; undefined for anything else. */
  readonly color: OptionColor | undefined;
}

/** The suggestions for the word at the caret, and where that word is in the text. */
interface Suggested {
  readonly from: number;
  readonly to: number;
  readonly items: readonly Suggestion[];
}

/** The most suggestions shown at once. */
const MAX_SUGGESTIONS = 8;

/** GitHub's qualifiers that aren't one field's name, with what each is for. */
const QUALIFIERS: readonly (readonly [string, string])[] = [
  ["is", "open, closed, merged, draft, issue, pr"],
  ["reason", "why an issue closed"],
  ["assignee", "who it's assigned to"],
  ["author", "who opened it"],
  ["reviewers", "who's asked to review"],
  ["label", "a label"],
  ["repo", "a repository"],
  ["milestone", "a milestone"],
  ["type", "an issue type"],
  ["parent-issue", "its parent issue"],
  ["updated", "when it last changed"],
  ["created", "when it was made"],
  ["has", "has a value in a field"],
  ["no", "has no value in a field"],
];

/** Built-in fields the filter already names by a qualifier above, or by GitHub's own word. */
const BUILT_IN: Readonly<Record<string, string>> = {
  ASSIGNEES: "assignee",
  LABELS: "label",
  MILESTONE: "milestone",
  REPOSITORY: "repo",
  ISSUE_TYPE: "type",
  PARENT_ISSUE: "parent-issue",
  REVIEWERS: "reviewers",
  SUB_ISSUES_PROGRESS: "sub-issues-progress",
  LINKED_PULL_REQUESTS: "linked-pull-requests",
};

const FIXED_VALUES: Readonly<Record<string, readonly string[]>> = {
  is: ["open", "closed", "merged", "draft", "issue", "pr"],
  reason: ["completed", "not planned", "duplicate", "reopened"],
  assignee: ["@me"],
  author: ["@me"],
  reviewers: ["@me"],
  updated: ["@today", "@today-7d", "@today-30d"],
  created: ["@today", "@today-7d", "@today-30d"],
};

/** How the filter names a field: GitHub's word for a built-in one, else its name in lowercase, spaces as hyphens. */
const qualifierOf = (f: FieldVal): string =>
  BUILT_IN[f.dataType] ?? f.name.toLowerCase().replace(/\s+/g, "-");

/** The Project's fields as the box suggests them: Title aside, each by its qualifier. */
function suggestFields(fields: readonly FieldVal[]): SuggestField[] {
  return fields
    .filter((f) => f.dataType !== "TITLE")
    .map((f) => ({
      qualifier: qualifierOf(f),
      name: f.name,
      values:
        f.dataType === "ITERATION"
          ? [
              "@current",
              "@next",
              "@previous",
              ...(f.iteration?.iterations.map((i) => i.title) ?? []),
            ]
          : f.dataType === "DATE"
            ? ["@today"]
            : f.options.map((o) => o.name),
      colors: Object.fromEntries(f.options.map((o) => [o.name, o.color])),
    }));
}

/** A value as the filter takes it: quoted where it holds a space or a comma. */
const quoted = (v: string): string => (/[\s,]/.test(v) ? `"${v}"` : v);

/** Where the word at `caret` starts: after the last space outside quotes before it. */
function wordStart(text: string, caret: number): number {
  let start = 0;
  let inQuotes = false;
  for (let k = 0; k < caret; k++) {
    const ch = text[k] ?? "";
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && /\s/.test(ch)) start = k + 1;
  }
  return start;
}

/** Where the word at `caret` ends: at the next space outside quotes, or the end. */
function wordEnd(text: string, caret: number, start: number): number {
  let inQuotes = (text.slice(start, caret).match(/"/g)?.length ?? 0) % 2 === 1;
  for (let k = caret; k < text.length; k++) {
    const ch = text[k] ?? "";
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && /\s/.test(ch)) return k;
  }
  return text.length;
}

/**
 * What to suggest for the word at `caret` in `text`: qualifiers that start with it, or, past a
 * qualifier's colon, the values that start with what follows (after the last comma, for a list).
 * Undefined when there's nothing to offer.
 */
function suggest(
  text: string,
  caret: number,
  fields: readonly SuggestField[],
): Suggested | undefined {
  const from = wordStart(text, caret);
  const to = wordEnd(text, caret, from);
  const word = text.slice(from, caret);
  const negate = word.startsWith("-") ? "-" : "";
  const body = word.slice(negate.length);
  const colon = body.indexOf(":");
  const items: Suggestion[] = [];
  if (colon < 0) {
    const typed = body.toLowerCase();
    // A bare word is a title's or a text's, so the box offers qualifiers once one is begun.
    if (typed === "") return undefined;
    const seen = new Set<string>();
    const offer = (q: string, note: string): void => {
      if (seen.has(q) || !q.startsWith(typed)) return;
      seen.add(q);
      items.push({
        label: q + ":",
        insert: negate + q + ":",
        note,
        color: undefined,
      });
    };
    for (const [q, note] of QUALIFIERS) offer(q, note);
    for (const f of fields) offer(f.qualifier, f.name);
  } else {
    const qualifier = body.slice(0, colon).toLowerCase();
    const after = body.slice(colon + 1);
    const comma = after.lastIndexOf(",");
    const before = after.slice(0, comma + 1);
    const typed = after
      .slice(comma + 1)
      .replace(/^"/, "")
      .toLowerCase();
    const field = fields.find((f) => f.qualifier === qualifier);
    const values =
      qualifier === "has" || qualifier === "no"
        ? fields.map((f) => f.qualifier)
        : (FIXED_VALUES[qualifier] ?? field?.values ?? []);
    for (const v of new Set(values)) {
      if (!v.toLowerCase().startsWith(typed) || v.toLowerCase() === typed)
        continue;
      items.push({
        label: v,
        insert: negate + body.slice(0, colon + 1) + before + quoted(v),
        note: "",
        color: field?.colors[v],
      });
    }
  }
  return items.length === 0
    ? undefined
    : { from, to, items: items.slice(0, MAX_SUGGESTIONS) };
}

/**
 * One qualifier and value as a filter term (`label:bug`, `status:"In Progress"`), for a value
 * clicked on a card.
 */
const termOf = (qualifier: string, value: string): string =>
  qualifier + ":" + quoted(value);

/**
 * A filter with one more term: the term after what's there, or the filter as it is when it holds
 * the term already, so a second click changes nothing.
 */
function filterWith(current: string | null, term: string): string {
  const now = (current ?? "").trim();
  const said = now.split(/\s+(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  if (said.some((t) => t.toLowerCase() === term.toLowerCase())) return now;
  return now === "" ? term : now + " " + term;
}

/** The text with a suggestion in place of the word, a space after it, and where the caret goes. */
function applied(
  text: string,
  s: Suggested,
  item: Suggestion,
): { readonly text: string; readonly caret: number } {
  // A qualifier waits for its value; a value ends the word.
  const tail = item.insert.endsWith(":") ? "" : " ";
  // What follows keeps its own space after a qualifier, and takes the one added after a value.
  const rest =
    tail === "" ? text.slice(s.to) : text.slice(s.to).replace(/^\s+/, "");
  const head = text.slice(0, s.from) + item.insert + tail;
  return { text: head + rest, caret: head.length };
}

export {
  MAX_SUGGESTIONS,
  applied,
  filterWith,
  qualifierOf,
  termOf,
  suggest,
  suggestFields,
  type SuggestField,
  type Suggested,
  type Suggestion,
};
