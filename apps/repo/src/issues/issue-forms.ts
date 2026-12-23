// A YAML issue form (`.github/ISSUE_TEMPLATE/*.yml`) from its file's text, as GitHub reads it
// (docs.github.com "Syntax for issue forms"), or why it isn't offered. Pure.
//
// Its scalars are read as they're written ("failsafe"), so an option `1.0` stays "1.0" and `yes` stays
// "yes", where YAML's usual types would make a number of the one and, on GitHub, a refusal of the other.
import { parse } from "yaml";
import * as Issues from "./issues.ts";

/** Fields a form may hold. */
const MAX_FIELDS = 100;
/** Choices in all of a form's fields together: with a text and a description a field, one engine render. */
const MAX_OPTIONS = 300;
/** Characters of a label or a choice, and of what explains one. */
const LABEL_CHARS = 500;
const HELP_CHARS = 10_000;

/** What was read from a form's file, before what every template has is checked. */
interface Read {
  readonly name: string;
  readonly about: string;
  readonly title: string;
  readonly labels: unknown;
  readonly assignees: unknown;
  readonly projects: unknown;
  readonly type: string;
  readonly fields: readonly Issues.FormField[];
}

type Why = { readonly why: string };
type Keys = Readonly<Record<string, unknown>>;

const isMap = (v: unknown): v is Keys =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A key's text; "" where it's absent, or isn't text. */
const textOf = (m: Keys, k: string): string => {
  const v = m[k];
  return typeof v === "string" ? v : "";
};

/** Text shown on one line, as a heading is. */
const lineOf = (m: Keys, k: string): string =>
  textOf(m, k).replace(/\s+/g, " ").trim().slice(0, LABEL_CHARS);

const isTrue = (m: Keys, k: string): boolean =>
  textOf(m, k).toLowerCase() === "true";

/** What two labels are compared by: GitHub's "too similar". Letters of any script count. */
const slugOf = (label: string): string =>
  label
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/^-+|-+$/g, "");

/** A whole number from 0, or undefined. */
function countOf(m: Keys, k: string): number | undefined {
  const v = textOf(m, k).trim();
  return /^\d{1,9}$/.test(v) ? Number(v) : undefined;
}

/** A field's choices, each a line of text and each different; or what's wrong with them. */
function choicesOf(raw: unknown, at: (v: unknown) => string): string[] | Why {
  if (!Array.isArray(raw) || raw.length === 0) return { why: "needs options" };
  const options = (raw as unknown[]).map((v) =>
    at(v).replace(/\s+/g, " ").trim().slice(0, LABEL_CHARS),
  );
  if (options.includes("")) return { why: "has an option with no text" };
  return new Set(options).size === options.length
    ? options
    : { why: "has the same option twice" };
}

/** One of `body`'s fields, its key from its id or its label; or what's wrong with it. */
function fieldOf(raw: unknown): Issues.FormField | Why {
  if (!isMap(raw)) return { why: "isn't a map of settings" };
  const type = textOf(raw, "type");
  if (type === "") return { why: "needs a type" };
  const a = isMap(raw["attributes"]) ? raw["attributes"] : {};
  if (type === "markdown") {
    const text = textOf(a, "value").slice(0, HELP_CHARS);
    return text.trim() === "" ? { why: "needs a value" } : { type, text };
  }
  const label = lineOf(a, "label");
  if (label === "") return { why: "needs a label" };
  const id = textOf(raw, "id");
  if (id !== "" && !/^[\w-]+$/.test(id))
    return { why: "has an id with something besides letters, digits, - and _" };
  const v = isMap(raw["validations"]) ? raw["validations"] : {};
  const asked = {
    key: id === "" ? slugOf(label) : id,
    id: id === "" ? null : id,
    label,
    description: textOf(a, "description").trim().slice(0, HELP_CHARS),
    required: isTrue(v, "required"),
  };
  switch (type) {
    case "input":
    case "textarea":
      return {
        type,
        ...asked,
        placeholder: textOf(a, "placeholder").slice(0, LABEL_CHARS),
        value: textOf(a, "value").slice(0, Issues.MAX_BODY),
        minLength: countOf(v, "min_length") ?? 0,
        // A fence's word: a language's name, never anything that could end the fence's line.
        render:
          type === "textarea"
            ? textOf(a, "render")
                .trim()
                .replace(/[`\s]+/g, "-")
                .slice(0, 50)
            : "",
      };
    case "upload":
      return { type, ...asked };
    case "dropdown": {
      const options = choicesOf(a["options"], (o) =>
        typeof o === "string" ? o : "",
      );
      if ("why" in options) return options;
      if (options.some((o) => o.toLowerCase() === "none"))
        return {
          why: 'has an option "None", which is what leaving it out says',
        };
      const chosen = countOf(a, "default");
      if (chosen !== undefined && chosen >= options.length)
        return { why: "has a default past its last option" };
      return {
        type,
        ...asked,
        options,
        multiple: isTrue(a, "multiple"),
        chosen: chosen ?? null,
      };
    }
    case "checkboxes": {
      const options = choicesOf(a["options"], (o) =>
        isMap(o) ? textOf(o, "label") : "",
      );
      if ("why" in options) return options;
      const all = a["options"] as readonly Keys[];
      return {
        type,
        ...asked,
        options: options.map((text, i) => ({
          label: text,
          required: isTrue(all[i] ?? {}, "required"),
        })),
      };
    }
    default:
      return {
        why: `is a "${type.slice(0, 50)}", which isn't a kind of field`,
      };
  }
}

/** `body`'s fields, or why the form isn't offered: the first thing wrong, its field counted from 1. */
function fieldsOf(raw: unknown): readonly Issues.FormField[] | Why {
  if (!Array.isArray(raw) || raw.length === 0)
    return { why: "needs a body with a field in it" };
  if (raw.length > MAX_FIELDS)
    return { why: `has more than ${String(MAX_FIELDS)} fields` };
  const fields: Issues.FormField[] = [];
  const at = new Map<string, number>();
  let options = 0;
  for (const [i, r] of (raw as unknown[]).entries()) {
    const f = fieldOf(r);
    if ("why" in f) return { why: `field ${String(i + 1)} ${f.why}` };
    fields.push(f);
    if (f.type === "markdown") continue;
    if (f.key === "")
      return {
        why: `field ${String(i + 1)} needs an id, since its label has no letter or digit`,
      };
    const same = at.get(f.key);
    if (same !== undefined)
      return {
        why: `fields ${String(same)} and ${String(i + 1)} need different ids, or labels that differ by more than punctuation`,
      };
    at.set(f.key, i + 1);
    if ("options" in f) options += f.options.length;
  }
  if (options > MAX_OPTIONS)
    return { why: `has more than ${String(MAX_OPTIONS)} options` };
  return at.size === 0
    ? { why: "needs a field to fill in, besides its text" }
    : fields;
}

/** The form in a file's text, or why it isn't offered. */
function formOf(text: string): Read | Why {
  let doc: unknown;
  try {
    doc = parse(text, { schema: "failsafe" });
  } catch (error) {
    return {
      // The parser's first line: what and where. The excerpt under it is the file's own.
      why:
        "doesn't parse: " +
        (error instanceof Error ? (error.message.split("\n")[0] ?? "") : ""),
    };
  }
  if (!isMap(doc)) return { why: "isn't a map of settings" };
  const name = lineOf(doc, "name");
  const about = lineOf(doc, "description");
  if (name === "" || about === "")
    return { why: "needs a name and a description" };
  const fields = fieldsOf(doc["body"]);
  if ("why" in fields) return fields;
  return {
    name,
    about,
    title: textOf(doc, "title"),
    labels: doc["labels"],
    assignees: doc["assignees"],
    projects: doc["projects"],
    type: lineOf(doc, "type"),
    fields,
  };
}

export { MAX_FIELDS, MAX_OPTIONS, formOf };
