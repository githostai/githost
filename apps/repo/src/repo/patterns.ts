// Ref patterns for writer scoping and protected refs (docs/api/repositories.md, "Ref patterns").
import { ENDED } from "../refs/refs.ts";
import { utf8Length } from "./utf8.ts";

/**
 * A pattern's length as written, in UTF-8 bytes, at most: bytes, because a token carries its ref
 * patterns in every claims seal, whose bound is in bytes.
 */
export const MAX_PATTERN = 256;

/** `main` → `refs/heads/main`; patterns starting with `refs/` are kept. */
export function normalizePattern(p: string): string {
  return p.startsWith("refs/") ? p : `refs/heads/${p}`;
}

export function validPattern(p: unknown): p is string {
  return (
    typeof p === "string" &&
    p.length > 0 &&
    utf8Length(p) <= MAX_PATTERN &&
    !/[\s\\\0]/.test(p)
  );
}

const cache = new Map<string, RegExp>();

function compile(pattern: string): RegExp {
  let re = cache.get(pattern);
  if (re === undefined) {
    const src = normalizePattern(pattern)
      .split(/(\*\*|\*)/)
      .map((part) =>
        part === "**"
          ? ".*"
          : part === "*"
            ? "[^/]*"
            : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"),
      )
      .join("");
    re = new RegExp(`^${src}$`);
    if (cache.size > 1000) cache.clear();
    cache.set(pattern, re);
  }
  return re;
}

export function matchesAny(ref: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => compile(p).test(ref));
}

/** More specific first: no wildcards, then more literal characters, then fewer wildcards. */
function specificity(p: string): [number, number, number] {
  const n = normalizePattern(p);
  const wild = (n.match(/\*/g) ?? []).length;
  return [wild > 0 ? 0 : 1, n.replace(/\*/g, "").length, -wild];
}

/** What a rule covers: its pattern, less the patterns it leaves out. */
export interface Covers {
  readonly pattern: string;
  readonly exclude: readonly string[];
}

/** A rule that says what it leaves out, or a stored one, whose settings do. Neither may leave it unsaid. */
type Covering =
  | Covers
  | {
      readonly pattern: string;
      readonly rule: { readonly exclude: readonly string[] };
    };

/** Whether a rule covers `ref`: its pattern matches, and none of those it leaves out does. */
export const covers = (ref: string, rule: Covering): boolean =>
  compile(rule.pattern).test(ref) &&
  !matchesAny(ref, "rule" in rule ? rule.rule.exclude : rule.exclude);

/** Whether `excluded` leaves out every name `pattern` matches. A pattern stands for its names: `**`, one with a slash and one without. */
export const coversAll = (
  excluded: readonly string[],
  pattern: string,
): boolean =>
  excluded.some((e) =>
    ["*", "*/*"].every((some) =>
      compile(e).test(normalizePattern(pattern).replaceAll("**", some)),
    ),
  );

/**
 * Every rule that covers `ref`, the most specific first, ties in `rules`' order: each holds it by
 * itself, so what one doesn't ask for another still may (githost#1047).
 */
export function covering<T extends Covering>(
  ref: string,
  rules: readonly T[],
): T[] {
  return rules
    .filter((r) => covers(ref, r))
    .map((r) => ({ r, s: specificity(r.pattern) }))
    .sort((a, b) => {
      const differs = b.s.findIndex((n, i) => n !== a.s[i]);
      return differs === -1 ? 0 : (b.s[differs] ?? 0) - (a.s[differs] ?? 0);
    })
    .map(({ r }) => r);
}

/**
 * Of `rules`, those that hold an agent's own save, made or added to (refs.ts ENDED): the ones written for saved
 * work by name (`ended/**`). A wider one, such as `**`, is about the branches people work on, and holding a save
 * to it would lose the work (githost#1051).
 */
export const holdingSaves = <T extends { readonly pattern: string }>(
  rules: readonly T[],
): T[] => rules.filter((r) => normalizePattern(r.pattern).startsWith(ENDED));

/** "rule for main", "rules for main and release/*": how a refusal names the rules that hold a branch. */
export function rulesNamed(rules: readonly Pick<Covers, "pattern">[]): string {
  const names = rules.map((r) => r.pattern.replace(/^refs\/heads\//, ""));
  return names.length === 1
    ? `rule for ${names.join("")}`
    : `rules for ${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
}

/**
 * Whether some name could match both patterns. `*` stops at a slash and `**` doesn't. Each step reads one
 * character of one of them, so it's at most the product of their lengths.
 */
export function overlaps(a: string, b: string): boolean {
  const parts = (p: string): string[] =>
    normalizePattern(p).match(/\*\*|[^]/g) ?? [];
  const [x, y] = [parts(a), parts(b)];
  const wild = (c: string | undefined): boolean => c === "*" || c === "**";
  /** What a wildcard takes in: a character, or the other's wildcard, whose names it then shares. */
  const takes = (w: string, c: string): boolean => w === "**" || c !== "/";
  const seen = new Set<number>();
  const go: [number, number][] = [[0, 0]];
  for (let at = go.pop(); at !== undefined; at = go.pop()) {
    const [i, j] = at;
    const key = i * (y.length + 1) + j;
    if (seen.has(key)) continue;
    seen.add(key);
    if (i === x.length && j === y.length) return true;
    const [c, d] = [x[i], y[j]];
    // A wildcard may stand for nothing more.
    if (wild(c)) go.push([i + 1, j]);
    if (wild(d)) go.push([i, j + 1]);
    if (c === undefined || d === undefined) continue;
    if (wild(c) && !wild(d) && takes(c, d)) go.push([i, j + 1]);
    else if (wild(d) && !wild(c) && takes(d, c)) go.push([i + 1, j]);
    else if (c === d) go.push([i + 1, j + 1]);
  }
  return false;
}
