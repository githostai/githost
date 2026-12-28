// Sending once (githost#787). When a repository doesn't answer, nobody can tell whether what was sent was
// posted, and sending it again could post it twice. So a comment box, a review and a new issue each
// carry an id of their own (components/SendId.astro), and the Repo posts one id once
// (@githost/repo/sends). Then the middleware's answer is a page that says it can't tell yet
// and sends the same thing again by itself (pages/-/unsure.astro), and that can ask what became of it
// and stop it (pages/-/sent.astro).
import type { KeptField } from "./kept-words.ts";

/** The field that carries a box's id. */
export const SEND_ID = "sent_id";
/** On the pages below: where the form was first posted, how often it's been tried, and what to do. */
export const SENT_TO = "sent_to";
export const SENT_TRIES = "sent_tries";
export const SENT_DO = "sent_do";
/** In a form whose page isn't what it posts on, as a Project's panel: the path of the issue or pull request. */
export const SENT_ON = "sent_on";
/** With `sent_do=update`: what was posted already, as `<kind>:<id>`. */
export const SENT_MADE = "sent_made";
const OWN: ReadonlySet<string> = new Set([
  SENT_TO,
  SENT_TRIES,
  SENT_DO,
  SENT_MADE,
]);
/** The page that stops or updates what was sent. */
export const SENT_PAGE = "/-/sent";

const ID = /^[0-9a-f-]{32,36}$/;
const KINDS = ["issue", "comment", "review", "line-comment", "draft"] as const;
export type SentKind = (typeof KINDS)[number];

/** What a send posted: on (or as) issue or pull request `number`. */
export interface Posted {
  readonly kind: SentKind;
  readonly number: number;
  readonly made: number;
}

/**
 * What the Repo said of a send's id besides posting it: `spent`, it can't post anything now (it was
 * stopped, or what it posted has been deleted), or what it had posted before, in other words than these.
 */
export type SendSaid = "spent" | Posted;

/** A new box's id. A page served without https has no randomUUID. */
export const newSendId = (): string =>
  typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : [...crypto.getRandomValues(new Uint8Array(16))]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

/** One form that's posted once however often it's sent. */
export interface Sending {
  readonly id: string;
  /** Where it's posted: a path of this site's. */
  readonly to: string;
  /** The page of what it's posted on: `to`, but for a form that says otherwise (SENT_ON). */
  readonly on: string;
  /** A comment into its writer's own pending review, which nobody else sees yet. */
  readonly draft: boolean;
  /** A message, which goes to somebody's Inbox: it can't be stopped, taken back or changed. */
  readonly message: boolean;
  /** How often it has been sent without an answer. */
  readonly tries: number;
  /** Its sender asked to stop it. */
  readonly stopping: boolean;
}

const textOf = (
  sent: readonly (readonly [string, unknown])[],
  name: string,
): string => {
  const v = sent.find(([k]) => k === name)?.[1];
  return typeof v === "string" ? v : "";
};

/** Any origin that's nobody's: only to resolve a path as a browser does. */
const NOWHERE = "https://githost.invalid";

/** A path of this site's from a form's field, as a browser reads it; undefined for anything else. */
export function ownPath(raw: string): string | undefined {
  if (!raw.startsWith("/") || !URL.canParse(raw, NOWHERE)) return undefined;
  const at = new URL(raw, NOWHERE);
  // A path that starts with two slashes is another site's address where it's used next.
  return at.origin === NOWHERE && !at.pathname.startsWith("//")
    ? at.pathname + at.search
    : undefined;
}

/**
 * The page of what the box that writes to an agent posts on (components/agents/WriteBox.astro): the repository's,
 * which its reader may have chosen in it.
 */
function writtenOn(
  sent: readonly (readonly [string, unknown])[],
): string | undefined {
  const repo = textOf(sent, "repo");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return undefined;
  const number = textOf(sent, "number");
  const act = textOf(sent, "action");
  if (act === "open-issue") return `/${repo}/issues/new`;
  return act === "comment" && /^[1-9]\d*$/.test(number)
    ? `/${repo}/issues/${number}`
    : undefined;
}

/**
 * The form posted to `from` as one that's posted once; null when it carries no id, or has nothing to post.
 */
export function sendingOf(
  sent: readonly (readonly [string, unknown])[],
  from: string,
): Sending | null {
  const id = textOf(sent, SEND_ID);
  if (!ID.test(id)) return null;
  // With no words there's nothing to post twice: closing it again is closing it.
  if (textOf(sent, "body").trim() === "") {
    if (/^(?:close|close-not-planned|reopen)$/.test(textOf(sent, "action")))
      return null;
    if (textOf(sent, "event") === "ASK") return null;
  }
  const act = textOf(sent, SENT_DO);
  const there = from === SENT_PAGE;
  if (there && act !== "stop") return null;
  const to = there ? ownPath(textOf(sent, SENT_TO)) : from;
  const message = textOf(sent, "action") === "message";
  if (to === undefined || (there && message)) return null;
  const tries = Number(textOf(sent, SENT_TRIES));
  return {
    id,
    to,
    on: ownPath(textOf(sent, SENT_ON)) ?? writtenOn(sent) ?? to,
    draft:
      textOf(sent, "action") === "line-comment" &&
      textOf(sent, "mode") === "review",
    message,
    tries: Number.isSafeInteger(tries) && tries > 0 ? tries : 0,
    stopping: there,
  };
}

/** The id a form carries for its write; undefined for none, or one that isn't an id. */
export const sendIdOf = (form: FormData): string | undefined =>
  sendingOf([...form.entries()], "/")?.id;

/** The form as it was first sent: without what these pages added. */
export const asSent = (fields: readonly KeptField[]): KeptField[] =>
  fields.filter((f) => !OWN.has(f.name));

/** The same form with an id of its own, so sending it posts it anew. */
export const anew = (fields: readonly KeptField[]): KeptField[] =>
  asSent(fields).map((f) =>
    f.name === SEND_ID ? { ...f, value: newSendId() } : f,
  );

/** `kind:id` from a form, with the page of what it's on; undefined when it isn't one. */
export function postedOf(raw: string, page: string): Posted | undefined {
  const [kind, id = ""] = raw.split(":");
  const known = KINDS.find((k) => k === kind);
  const made = Number(id);
  if (known === undefined || !Number.isSafeInteger(made) || made <= 0)
    return undefined;
  const on = /^\/[^/]+\/[^/]+\/(?:issues|pull)\/(\d+)/.exec(page)?.[1];
  const number = known === "issue" ? made : Number(on);
  return Number.isSafeInteger(number) && number > 0
    ? { kind: known, number, made }
    : undefined;
}

const ANCHOR: Readonly<Record<SentKind, string>> = {
  issue: "",
  comment: "#issuecomment-",
  review: "#pullrequestreview-",
  "line-comment": "#discussion_r",
  draft: "#discussion_r",
};

/** Where what was posted is, from the page `on` of what it's on; `done` is said there. */
export function postedAt(on: string, p: Posted, done?: string): string {
  const [, repo = "", pull] = /^(\/[^/]+\/[^/]+)\/(pull\/\d+)?/.exec(on) ?? [];
  const page = `${repo}/${pull ?? `issues/${String(p.number)}`}`;
  const said = done === undefined ? "" : `?${new URLSearchParams({ done })}`;
  return (
    page + said + (p.kind === "issue" ? "" : ANCHOR[p.kind] + String(p.made))
  );
}

/** What happened to it, said to its writer: a draft is seen by them alone, so it was never "posted". */
export const madeWord = (draft: boolean): string =>
  draft ? "added to your review" : "posted";

/** Its earlier send went through before its words were changed. */
export const saidBefore = (draft: boolean): string =>
  `This was already ${madeWord(draft)}, in the words it had before you changed them.`;

/** Why a try that came after an unanswered one was refused, without claiming that nothing was posted. */
export const stillUnsure = (why: string): string =>
  why
    .replace(/,? so this wasn't saved\./, ".")
    .replace(/^This wasn't saved\.\s*/, "")
    .replace(/^Not sent: (.)/, (_, first: string) => first.toUpperCase());
