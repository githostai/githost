// A YAML issue form's answers (repo's issue-forms.ts reads the form): what each field starts with, what
// was posted, what's wrong with it, and the Markdown the issue is opened with, which is what GitHub
// writes for the same answers. Pure.
import type * as Issues from "@githost/repo/issues";

export type Field = Issues.FormField;
type Asked = Exclude<Field, { type: "markdown" }>;

/** Each field's answer by its key: a text, the options chosen, or the numbers of the boxes ticked. */
export type Answers = ReadonlyMap<string, readonly string[]>;

/** What a field's answer is posted as. */
const PREFIX = "answer.";
export const nameOf = (f: Asked): string => PREFIX + f.key;
/** The id of its control on the page, the first of several: where a link to its answer goes. */
export const idOf = (f: Asked): string => "answer-" + f.key;

/** The New issue form's own link fields, which a field's id doesn't take. */
const TAKEN = new Set([
  "template",
  "title",
  "body",
  "labels",
  "assignees",
  "milestone",
  "projects",
  "type",
]);

const askedOf = (fields: readonly Field[]): Asked[] =>
  fields.filter((f): f is Asked => f.type !== "markdown");

/** A browser posts line breaks as CRLF. */
const lf = (s: string): string => s.replace(/\r\n?/g, "\n");

/** What the form starts with: what a link gives a field by its id (`?version=1.2`), or its own default. */
export function startAnswers(
  fields: readonly Field[],
  link?: URLSearchParams,
): Answers {
  return new Map(
    askedOf(fields).map((f): readonly [string, readonly string[]] => {
      const given =
        f.id === null || TAKEN.has(f.id) ? null : (link?.get(f.id) ?? null);
      switch (f.type) {
        case "input":
        case "textarea":
          return [f.key, [given ?? f.value]];
        case "upload":
          return [f.key, [given ?? ""]];
        case "checkboxes":
          return [f.key, []];
        case "dropdown": {
          const own = f.chosen === null ? undefined : f.options[f.chosen];
          const start = own === undefined ? [] : [own];
          if (given === null) return [f.key, start];
          // An option may hold a comma itself, so the whole is tried first.
          const asked = f.options.includes(given)
            ? [given]
            : f.multiple
              ? given.split(",").map((x) => x.trim())
              : [];
          const known = f.options.filter((o) => asked.includes(o));
          return [f.key, known.length > 0 ? known : start];
        }
        default:
          return f satisfies never;
      }
    }),
  );
}

/** What was posted for each field: only options and boxes the form has. */
export function postedAnswers(
  fields: readonly Field[],
  form: FormData,
): Answers {
  return new Map(
    askedOf(fields).map((f): readonly [string, readonly string[]] => {
      const all = form
        .getAll(nameOf(f))
        .filter((v): v is string => typeof v === "string");
      switch (f.type) {
        case "dropdown": {
          const chosen = f.options.filter((o) => all.includes(o));
          return [f.key, f.multiple ? chosen : chosen.slice(0, 1)];
        }
        case "checkboxes":
          return [
            f.key,
            f.options.flatMap((o, i) =>
              all.includes(o.label) ? [String(i)] : [],
            ),
          ];
        case "input":
        case "textarea":
        case "upload":
          return [f.key, [lf(all[0] ?? "")]];
        default:
          return f satisfies never;
      }
    }),
  );
}

/** The questions whose answers are in `wrong`, in the form's order, each with where it is on the page. */
export const wrongFields = (
  fields: readonly Field[],
  wrong: ReadonlyMap<string, string>,
): { readonly label: string; readonly id: string }[] =>
  askedOf(fields)
    .filter((f) => wrong.has(f.key))
    .map((f) => ({ label: f.label, id: idOf(f) }));

/** What's wrong with each answer, by its field's key: nothing when the issue can be opened. */
export function wrongAnswers(
  fields: readonly Field[],
  answers: Answers,
): ReadonlyMap<string, string> {
  const wrong = new Map<string, string>();
  for (const f of askedOf(fields)) {
    const given = answers.get(f.key) ?? [];
    const text = (given[0] ?? "").trim();
    if (f.type === "checkboxes") {
      const missed = f.options.some(
        (o, i) => o.required && !given.includes(String(i)),
      );
      if (missed) wrong.set(f.key, "Tick every box marked required.");
      else if (f.required && given.length === 0)
        wrong.set(f.key, "Tick at least one.");
    } else if (f.type === "dropdown") {
      if (f.required && given.length === 0)
        wrong.set(f.key, f.multiple ? "Choose at least one." : "Choose one.");
    } else if (f.required && text === "") wrong.set(f.key, "Fill this in.");
    else if (f.type !== "upload" && text !== "" && text.length < f.minLength)
      wrong.set(f.key, `Write at least ${String(f.minLength)} characters.`);
  }
  return wrong;
}

const NOTHING = "_No response_";

/** `text` as a code block, its fence longer than any run of backticks in it. */
function fenced(text: string, language: string): string {
  const runs = text.match(/`{3,}/g) ?? [];
  const fence = "`".repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
  return `${fence}${language}\n${text}\n${fence}`;
}

function answerText(f: Asked, given: readonly string[]): string {
  if (f.type === "checkboxes")
    return f.options
      .map((o, i) => `- [${given.includes(String(i)) ? "x" : " "}] ${o.label}`)
      .join("\n");
  if (f.type === "dropdown")
    return given.length === 0 ? NOTHING : given.join(", ");
  const text = given[0] ?? "";
  // Left empty, one shown as code says so like any other. GitHub's form writes that or an empty block, and an empty
  // block reads as something that failed to load.
  if (f.type === "textarea" && f.render !== "" && text.trim() !== "")
    return fenced(text.replace(/\s+$/, ""), f.render);
  return text.trim() === "" ? NOTHING : text.trim();
}

const section = (heading: string, text: string): string =>
  `### ${heading}\n\n${text}`;

/** The issue's text: each field's label as a heading, its answer under it. */
export const issueBody = (fields: readonly Field[], answers: Answers): string =>
  askedOf(fields)
    .map((f) => section(f.label, answerText(f, answers.get(f.key) ?? [])))
    .join("\n\n");

/** The answers posted to a form that's no longer there, as text, so nothing typed is lost. */
export function answersAsText(form: FormData): string {
  const names = [...new Set(form.keys())].filter((k) => k.startsWith(PREFIX));
  return names
    .map((k) => {
      const texts = form
        .getAll(k)
        .filter((v): v is string => typeof v === "string")
        .map((v) => lf(v).trim())
        .filter((v) => v !== "");
      return texts.length === 0
        ? ""
        : section(k.slice(PREFIX.length), texts.join(", "));
    })
    .filter((s) => s !== "")
    .join("\n\n");
}

/**
 * The Markdown a form shows, in the order it's drawn, for one render: each field's text or description,
 * then each of its checkboxes' labels.
 */
export const shownMarkdown = (fields: readonly Field[]): string[] =>
  fields.flatMap((f) =>
    f.type === "markdown"
      ? [f.text]
      : f.type === "checkboxes"
        ? [f.description, ...f.options.map((o) => o.label)]
        : [f.description],
  );

/** A rendered line's HTML without its paragraph, to stand in a label; undefined when it's more than one. */
export function lineHtml(html: string): string | undefined {
  const m = /^<p[^>]*>([\s\S]*)<\/p>$/.exec(html.trim());
  const inner = m?.[1];
  return inner === undefined || /<\/?p[\s>]/.test(inner) ? undefined : inner;
}
