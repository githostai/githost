// A key in what somebody wrote, which githost refused before it was stored (apps/repo/src/repo/leaked-words.ts), read from
// the refusal's own words, as a rule's and a mod's are (rule-words.ts). An agent and `gh` are given those words as they
// are. A person's page says it shorter, beside what they wrote (pages/-/kept.astro). Pure.

/** A key the refusal names, never its text. */
export interface KeyIn {
  /** "Stripe API Key". */
  readonly kind: string;
  /** "its text", "its title", "its notes", "its comment on a.ts". */
  readonly where: string;
  readonly line: number;
}
export interface KeysIn {
  readonly keys: readonly KeyIn[];
  /** The repository it was written in, "owner/name". */
  readonly repo: string;
  /** What each is allowed by; empty when there are too many to allow from the page. */
  readonly placeholders: readonly string[];
}

/** Where the button "It isn't a real key" goes, and what it carries besides the form's own fields. */
export const NOT_A_KEY_PAGE = "/-/not-a-key";
export const KEY_REPO = "key_repo";
export const KEY_ALLOW = "key_allow";
export const KEY_SEND = "key_send";
export const KEY_FIELDS: ReadonlySet<string> = new Set([
  KEY_REPO,
  KEY_ALLOW,
  KEY_SEND,
]);
/** The most allowed at one press: each is a call. More are taken out, or allowed one at a time on their own pages. */
export const MOST_ALLOWED = 3;

const EACH =
  /([A-Z][^:;]*?|npm [^:;]*?) in (its (?:title|name|description|notes|text|comment on [^;]+?)|a label's name) line (\d+)(?=; |\. Take it out)/gu;
const PLACE =
  /https?:\/\/[^\s/]+\/([\w.-]+\/[\w.-]+)\/settings\/secrets\/actions\/new/u;
const ALLOWED_BY = /\/unblock-secret\/([0-9A-Za-z]{27})/gu;

/** The keys a refusal names, or undefined when it's about something else. */
export function keysIn(why: string): KeysIn | undefined {
  if (!why.startsWith("Push protection refused this ")) return undefined;
  const found = [...why.matchAll(EACH)];
  const repo = PLACE.exec(why)?.[1];
  if (repo === undefined || found.length === 0) return undefined;
  const placeholders = [...why.matchAll(ALLOWED_BY)].map((m) => m[1] ?? "");
  return {
    keys: found.map(([, kind = "", where = "", line = ""]) => ({
      kind,
      where,
      line: Number(line),
    })),
    repo,
    placeholders: placeholders.length > MOST_ALLOWED ? [] : placeholders,
  };
}

/** What was found and where, as a page says it: "Stripe API Key, line 2". A title and a name have one line. */
export const foundIn = (found: KeysIn): string =>
  found.keys
    .map(({ kind, where, line }) =>
      where === "its title" || where === "its name"
        ? `${kind}, in the ${where.slice("its ".length)}`
        : where === "a label's name"
          ? `${kind}, in ${where}`
          : `${kind}, line ${String(line)}`,
    )
    .join("; ");

/** The lines the keys are on, of those found at one of `where`. */
export const linesIn = (found: KeysIn, ...where: string[]): number[] =>
  found.keys.filter((k) => where.includes(k.where)).map((k) => k.line);

/**
 * Where a page that draws its own form again sends a refusal for a key instead: back to itself with the reason, which
 * the middleware answers with the page that points the key out. Undefined for any other reason, and where nobody's
 * keeping the words (`kept`), since they'd be lost.
 */
export function keyedAway(
  url: URL,
  why: string,
  kept: boolean,
): string | undefined {
  if (!kept || keysIn(why) === undefined) return undefined;
  const to = new URL(url);
  to.searchParams.set("failed", why);
  return to.pathname + to.search;
}

/** The placeholders a form carries; undefined unless it's a few of them, as this page gives. */
export function allowedOf(raw: string): readonly string[] | undefined {
  const each = raw.split(",");
  return each.length <= MOST_ALLOWED &&
    each.every((p) => /^[0-9A-Za-z]{27}$/.test(p))
    ? each
    : undefined;
}
