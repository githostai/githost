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
