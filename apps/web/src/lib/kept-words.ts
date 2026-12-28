// What someone wrote, kept when their save didn't happen. A form answers a refused write by
// redirecting with `failed=`, and a post from someone signed out would go to sign in: either way the
// words went with it. The middleware (src/middleware.ts) reads the post's words here and answers
// with pages/-/kept.astro instead: why, the words to edit or copy, and the same form to send again.
// The page says which fields were typed in, with their labels, as it sends the form
// (lib/typed-fields.ts); without script, those named as prose here are what's kept.
// So every form keeps what's written in it, with nothing of its own to add. A page that draws itself
// again with the words in place does better, and isn't touched.

import { KEY_FIELDS } from "./key-in-words.ts";
import type { Sending } from "./sent.ts";

/** The fields people write prose in, by name. Only these: a secret's `value` is never shown back. */
export const PROSE: ReadonlySet<string> = new Set([
  "bio",
  "body",
  "commit_message",
  "content",
  "description",
  "markdown",
  "message",
  "note",
  "readme",
  "reason",
  "requests",
  "sentence",
  "text",
  "why",
  "words",
]);
/** A title is shown to edit beside the prose; without script, a post of nothing else isn't kept. */
const TITLES: ReadonlySet<string> = new Set(["title", "commit_title"]);
/** Typed only to go ahead or to prove something, never something to keep: a name typed to confirm, a code. */
const PASSING: ReadonlySet<string> = new Set(["verify", "code"]);
/** The field a page adds as it sends a form: what was typed in it, as TypedField[] in JSON. */
export const TYPED = "kept_typed";
/** One line's kinds of input, or a text area (`textarea`). */
const KINDS = [
  "textarea",
  "text",
  "email",
  "url",
  "tel",
  "number",
  "date",
  "time",
] as const;
export type TypedKind = (typeof KINDS)[number];
/** A field's name, its label ("" for none) and its kind. */
export type TypedField = readonly [
  name: string,
  label: string,
  kind: TypedKind,
];
/** `type` as a kind people type in; undefined for one they pick from, search with or keep secret. */
export const typedKind = (type: string): TypedKind | undefined =>
  KINDS.find((k) => k === type);
/** The most fields a form is taken to say, and the longest label. */
const MOST_TYPED = 100;
const LONGEST_LABEL = 100;
/** Fields that hold a secret: never written into a page, so their form can't be sent again from it. */
const SECRET = /^(?:value|key)$|token|secret|password/;
/** The field a kept form carries: the account that wrote it, and the only one it's sent as. */
export const KEPT_AS = "kept_as";
/** Text areas that hold a list or a value rather than prose: not kept (kept-words.test.ts knows every one). */
export const NOT_PROSE: ReadonlySet<string> = new Set([
  "domains",
  "except",
  "hosts",
  "options",
  "paths",
  "patterns",
  "repos",
  "value",
]);
/** The pages someone signs in or joins by. */
const SIGNING_IN = /^\/(?:signin|join)(?:\/|$)/;
/** The longest post read for its words, in bytes: past it, the answer is the form's own. */
const MOST = 2_000_000;

export interface KeptField {
  readonly name: string;
  readonly value: string;
  /** How it's drawn: prose in a text area, a line on one, anything else carried unseen. */
  readonly as: "prose" | "line" | "hidden";
  /** What the form called it; undefined where it didn't say. */
  readonly label?: string | undefined;
  /** For a line, its input's type: a date is picked again as one. */
  readonly type?: Exclude<TypedKind, "textarea"> | undefined;
  /** Whether the page said it was typed: such a field is reason enough to keep the form. */
  readonly typed?: true | undefined;
}
export interface Kept {
  /** Where the form was posted, and is sent again. */
  readonly action: string;
  readonly fields: readonly KeptField[];
  /** The account it may be sent again as; null when the words are only here to copy. */
  readonly sendAs: string | null;
  /** Whether the form also held a secret, which isn't kept. */
  readonly secret: boolean;
  /** Why it wasn't saved: the form's own reason, or what stood in the way. */
  readonly why: string;
  /** The page to go back to. */
  readonly back: string;
  readonly status: number;
  readonly signedOut: boolean;
  /** githost failed partway, so it may have been saved all the same (Refusal.unknown). */
  readonly unknown?: boolean | undefined;
  /** It was stopped before it was posted (pages/-/sent.astro): nothing went wrong. */
  readonly stopped?: true;
  /** A comment into its writer's own pending review (Sending.draft): it's added there, not posted. */
  readonly draft?: boolean | undefined;
  /** It had been posted before its words were changed: what, and where it is. */
  readonly posted?:
    | { readonly href: string; readonly made: string }
    | undefined;
}

/** A form that may have been posted, and is sent again as it was (pages/-/unsure.astro). */
export interface Unsure {
  readonly sending: Sending;
  readonly fields: readonly KeptField[];
  readonly sendAs: string;
  /** What didn't answer, where its reader may know. */
  readonly name: string | null;
  /** It was the reader's own account. */
  readonly account: boolean;
  /** Why this last try was refused; null when nothing answered. */
  readonly why: string | null;
  readonly status: number;
  readonly signedOut: boolean;
}

/** What the page said was typed (TYPED), by name. It's the browser's word: anything not in shape is left out. */
function saidTyped(
  sent: readonly [string, unknown][],
): Map<string, { label: string | undefined; kind: TypedKind }> {
  const said = new Map<
    string,
    { label: string | undefined; kind: TypedKind }
  >();
  const json = sent.find(([name]) => name === TYPED)?.[1];
  if (typeof json !== "string") return said;
  let list: unknown;
  try {
    list = JSON.parse(json);
  } catch {
    return said;
  }
  if (!Array.isArray(list)) return said;
  for (const one of list.slice(0, MOST_TYPED) as unknown[]) {
    if (!Array.isArray(one)) continue;
    const [name, label, type] = one as unknown[];
    const kind = typeof type === "string" ? typedKind(type) : undefined;
    if (typeof name !== "string" || kind === undefined || PASSING.has(name))
      continue;
    said.set(name, {
      label:
        typeof label === "string" && label !== ""
          ? label.slice(0, LONGEST_LABEL)
          : undefined,
      kind,
    });
  }
  return said;
}

/** The form's fields, its words marked and its secrets left out; null when nobody wrote anything. */
export function wordsOf(
  entries: Iterable<[string, unknown]>,
): { fields: KeptField[]; secret: boolean } | null {
  const fields: KeptField[] = [];
  let secret = false;
  const sent = [...entries];
  // An edit sends what it started from beside each field, as `<name>_was`: the same text in both is
  // nothing they wrote. A form sends CRLF, whatever it was given.
  const lines = (v: unknown) =>
    typeof v === "string" ? v.replace(/\r\n?/g, "\n") : undefined;
  const was = new Map(sent.map(([name, value]) => [name, lines(value)]));
  const untouched = (name: string, value: string) =>
    was.get(`${name}_was`) === lines(value);
  const said = saidTyped(sent);
  // Once the page has said what was typed, a field named as prose that isn't in it is carried unseen: a comment
  // form's `reason` is the one a close was given, not something they wrote.
  const byName = said.size === 0;
  for (const [name, value] of sent) {
    if (
      typeof value !== "string" ||
      name === KEPT_AS ||
      name === TYPED ||
      KEY_FIELDS.has(name)
    )
      continue;
    if (SECRET.test(name)) {
      secret ||= value !== "";
      continue;
    }
    const typed = said.get(name);
    if (untouched(name, value)) fields.push({ name, value, as: "hidden" });
    else if (typed !== undefined)
      fields.push({
        name,
        value,
        label: typed.label,
        typed: true,
        ...(typed.kind === "textarea"
          ? { as: "prose" }
          : { as: "line", type: typed.kind }),
      });
    else if (byName && PROSE.has(name))
      fields.push({ name, value, as: "prose" });
    else if (TITLES.has(name))
      fields.push({ name, value, as: "line", label: "Title" });
    else fields.push({ name, value, as: "hidden" });
  }
  // A reaction's `content` is the emoji picked, not something written.
  if (fields.some((f) => f.name === "action" && f.value === "react"))
    return null;
  return fields.some(isWords) ? { fields, secret } : null;
}

/** A form with no words in it, carried whole. */
export const unseen = (entries: Iterable<[string, unknown]>): KeptField[] =>
  [...entries].flatMap(([name, value]) =>
    typeof value === "string" &&
    name !== KEPT_AS &&
    name !== TYPED &&
    !KEY_FIELDS.has(name)
      ? [{ name, value, as: "hidden" as const }]
      : [],
  );

/** Whether a field holds something they wrote, which a refused save would lose. */
const isWords = (f: KeptField): boolean =>
  (f.as === "prose" || f.typed === true) && f.value.trim() !== "";

/** The kept fields as the page would say them (TYPED), for the form that sends them again. */
export const typedAgain = (fields: readonly KeptField[]): TypedField[] =>
  fields
    .filter((f) => f.typed === true)
    .map((f) => [f.name, f.label ?? "", f.type ?? "textarea"]);

/**
 * Whether a request is a person's browser sending a form, whose words are worth reading: a page
 * navigation (a script's fetch handles its own answer), urlencoded (an upload's files couldn't be
 * sent again), and no larger than MOST. Signing in and joining aren't saves: their pages answer
 * for themselves, and going back to sign-in from one says nothing of being signed out.
 */
export function keepable(request: Request): boolean {
  const length = Number(request.headers.get("content-length") ?? "NaN");
  return (
    request.method === "POST" &&
    !SIGNING_IN.test(new URL(request.url).pathname) &&
    request.headers.get("sec-fetch-dest") === "document" &&
    (request.headers.get("content-type") ?? "").startsWith(
      "application/x-www-form-urlencoded",
    ) &&
    length <= MOST
  );
}

/**
 * Whether a page still has the words in it, as one that draws its form again does. A line is looked
 * for as a field's value, since a word or a number is on many pages anyway. Anything else is
 * looked for by its longest run that HTML writes as it is: no quote, bracket, ampersand or line
 * break. One with no such run can't be found, so it counts as missing.
 */
export function showsWords(
  html: string,
  fields: readonly KeptField[],
): boolean {
  return fields.filter(isWords).every((f) => {
    if (f.as === "line" && !/[&<>"'`]/.test(f.value))
      return html.includes(`value="${f.value}"`);
    const run = f.value
      .split(/[&<>"'`\r\n]/)
      .reduce((a, b) => (b.length > a.length ? b : a), "")
      .trim();
    return run !== "" && html.includes(run);
  });
}

/** What a thrown error says of the save: a service's own 403 or 404 is one, anything else a fault. */
function statusOf(error: unknown): number {
  if (typeof error !== "object" || error === null) return 500;
  // A page that hands a post on to the not-found page can't: its body is read (Astro's error).
  if (Reflect.get(error, "name") === "RewriteWithBodyUsed") return 404;
  const status: unknown = Reflect.get(error, "status");
  return status === 403 || status === 404 ? status : 500;
}

/**
 * Whether a form that wasn't saved (`status`) can't be sent again as it was. One about its page as it
 * stood, a merge or a review of a commit (`head`) or money added to a budget (`was`), would only be
 * refused again: it's answered from the page as it is now. And money that may have been added
 * mustn't be added twice.
 */
export function onlyToCopy(
  status: number,
  fields: readonly KeptField[],
): boolean {
  const has = (name: string) => fields.some((f) => f.name === name);
  // Asking for somebody's review names the commit too, as the review's form does, and doesn't turn on it.
  const asks = fields.some((f) => f.name === "event" && f.value === "ASK");
  return (
    (status === 422 && !asks && (has("head") || has("was"))) ||
    (status === 500 && has("amount"))
  );
}

export interface Refusal {
  why: string;
  back: string;
  status: number;
  signedOut: boolean;
  /** githost failed partway, so it may have been saved all the same. */
  unknown: boolean;
}

/**
 * Why a form's save didn't happen, when its answer would drop the words: `res` is the answer, or
 * null when the page threw `error`; `updating` when a deploy's changeover refused it, before anything
 * was done (lib/changeover.ts). Null when it was saved, or the answer still shows the words.
 */
export async function refusalOf(
  res: Response | null,
  error: unknown,
  from: URL,
  fields: readonly KeptField[],
  updating = false,
): Promise<Refusal | null> {
  const back = from.pathname + from.search;
  if (updating)
    return {
      why: "githost is updating, so this wasn't saved. Send it again in a minute.",
      back,
      status: 503,
      signedOut: false,
      unknown: false,
    };
  const because = (status: number): Refusal => ({
    why:
      status === 404
        ? "This page isn't here anymore, or you can't see it now, so this wasn't saved."
        : status === 403
          ? "Your access doesn't reach this now, so this wasn't saved."
          : status === 429
            ? "You've sent a lot in a short time, so this wasn't saved. Wait a minute, then send it again."
            : status < 500
              ? "This wasn't saved."
              : "Something went wrong on our side, and part or all of this may have been saved. Look before you send it again.",
    back,
    status,
    signedOut: false,
    unknown: status >= 500,
  });
  if (res === null) return because(statusOf(error));
  if (res.status >= 400) {
    const html = (res.headers.get("content-type") ?? "").startsWith("text/html")
      ? await res.clone().text()
      : "";
    return showsWords(html, fields) ? null : because(res.status);
  }
  const location = res.headers.get("location");
  if (res.status !== 303 || location === null) return null;
  const to = new URL(location, from);
  if (to.origin !== from.origin) return null;
  if (to.pathname === "/signin")
    return {
      why: "You were signed out, so this wasn't saved.",
      back,
      status: 401,
      signedOut: true,
      unknown: false,
    };
  const why = to.searchParams.get("failed");
  // With `done` beside it, part of it was saved: sending it all again would save that part twice.
  if (why === null || why === "" || to.searchParams.has("done")) return null;
  to.searchParams.delete("failed");
  return {
    why,
    back: to.pathname + to.search + to.hash,
    status: 422,
    signedOut: false,
    unknown: false,
  };
}
