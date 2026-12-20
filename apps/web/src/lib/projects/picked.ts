// What a list's ticked rows send to Add to a project (lib/projects/add-to-project.ts), read: the list to
// go back to, and the numbers.

import { MAX_ADD_BATCH } from "./moves.ts";

/**
 * A list of the repository at `base` (its path) to go back to, as its own path and query without a word it said
 * before (`done`, `failed`), else its issues.
 */
export function backOf(base: string, raw: string): string {
  const m = /^(\/[^?#]*)(?:\?([^#]*))?$/.exec(raw);
  const path = m?.[1] ?? "";
  const own = [`${base}/issues`, `${base}/pulls`].map((p) => p.toLowerCase());
  if (!own.includes(path.toLowerCase())) return `${base}/issues`;
  const q = new URLSearchParams(m?.[2] ?? "");
  q.delete("done");
  q.delete("failed");
  const rest = q.toString();
  return rest === "" ? path : `${path}?${rest}`;
}

/** Each number once, in order, at most MAX_ADD_BATCH. */
export function numbersOf(raw: readonly string[]): readonly number[] {
  const out: number[] = [];
  for (const r of raw) {
    if (!/^[1-9]\d{0,9}$/.test(r)) continue;
    const n = Number(r);
    if (!out.includes(n)) out.push(n);
    if (out.length === MAX_ADD_BATCH) break;
  }
  return out;
}

/** Numbers as a sentence names them: "#6", "#6 and #8", "#6, #7 and #8". */
export function numbersSaid(ns: readonly number[]): string {
  const refs = ns.map((n) => `#${String(n)}`);
  return refs.length <= 1
    ? (refs[0] ?? "")
    : `${refs.slice(0, -1).join(", ")} and ${refs.at(-1) ?? ""}`;
}

/**
 * What one Add to a project did, exactly: how many it added to the Project (named in curly quotes,
 * which the list links), and by number those already in it and those it couldn't find.
 */
export function addedSaid(
  added: number,
  already: readonly number[],
  unreadable: readonly number[],
  title: string,
  pulls: boolean,
): string {
  const noun = (n: number) =>
    pulls
      ? n === 1
        ? "pull request"
        : "pull requests"
      : n === 1
        ? "issue"
        : "issues";
  const rest = [
    already.length > 0
      ? `${numbersSaid(already)} ${already.length === 1 ? "was" : "were"} already in it`
      : "",
    unreadable.length > 0 ? `${numbersSaid(unreadable)} couldn't be found` : "",
  ].filter((x) => x !== "");
  const to = `“${title}”`;
  return added > 0
    ? `Added ${String(added)} ${noun(added)} to ${to}${rest.length > 0 ? `; ${rest.join("; ")}` : ""}.`
    : `Nothing was added to ${to}: ${rest.join("; ")}.`;
}

/** A Project's address as the list's note may link it, or undefined for anything else. */
export function projectLinkOf(raw: string | null): string | undefined {
  return raw !== null &&
    /^\/(orgs|users)\/[^/?#\s]{1,100}\/projects\/[1-9]\d{0,9}$/.test(raw)
    ? raw
    : undefined;
}

/** A note split around its first quoted name (“…”), for the name to be linked; undefined without one. */
export function quotedIn(
  text: string,
): { before: string; name: string; after: string } | undefined {
  const m = /^([^“]*)“([^”]+)”([\s\S]*)$/.exec(text);
  return m === null
    ? undefined
    : { before: m[1] ?? "", name: m[2] ?? "", after: m[3] ?? "" };
}
