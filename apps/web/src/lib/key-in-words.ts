// A key in what somebody wrote, which githost refused before it was stored (apps/repo/src/repo/leaked-words.ts), read from
// the refusal's own words, as a rule's and a mod's are (rule-words.ts). An agent and `gh` are given those words as they
// are. A person's page says it shorter, beside what they wrote (pages/-/kept.astro). Pure.

/** A key the refusal names, never its text. */
export interface KeyIn {
  /** "Stripe API Key". */
  readonly kind: string;
  /** "its text", "its title", "its comment on a.ts". */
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
  /([A-Z][^:;]*?|npm [^:;]*?) in (its (?:title|description|text|comment on [^;]+?)) line (\d+), which you can allow at https?:\/\/[^\s/]+\/([\w.-]+\/[\w.-]+)\/security\/secret-scanning\/unblock-secret\/([0-9A-Za-z]{27})/gu;

/** The keys a refusal names, or undefined when it's about something else. */
export function keysIn(why: string): KeysIn | undefined {
  if (!why.startsWith("Push protection refused this ")) return undefined;
  const found = [...why.matchAll(EACH)];
  const repo = found[0]?.[4];
  if (repo === undefined) return undefined;
  return {
    keys: found.map(([, kind = "", where = "", line = ""]) => ({
      kind,
      where,
      line: Number(line),
    })),
    repo,
    placeholders:
      found.length > MOST_ALLOWED ? [] : found.map((m) => m[5] ?? ""),
  };
}

/** The placeholders a form carries; undefined unless it's a few of them, as this page gives. */
export function allowedOf(raw: string): readonly string[] | undefined {
  const each = raw.split(",");
  return each.length <= MOST_ALLOWED &&
    each.every((p) => /^[0-9A-Za-z]{27}$/.test(p))
    ? each
    : undefined;
}
