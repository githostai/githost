// What a text says it closes ("Fixes #3"), by GitHub's keywords: repo closes issues by it as the default branch moves, and
// the website tells one job's pushes from the next's by it (githost#1114).

/** References one text names that are read, at most. */
const CLOSING_REFS = 50;

/** A closing reference: `#n` (repo null) or `owner/name#n`. */
export interface ClosingRef {
  readonly repo: string | null;
  readonly number: number;
}

const CLOSING =
  /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\b:?\s+((?:[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100})?#\d{1,9})\b/gi;

/** Text outside code: fenced blocks and inline spans are ignored, as GitHub does. */
function prose(text: string | null): string {
  return (text ?? "")
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ");
}

/** The references a closing keyword names ("Fixes #3, closes #4" → 3, 4), once each. */
export function closingReferences(text: string | null): ClosingRef[] {
  const out = new Map<string, ClosingRef>();
  for (const m of prose(text).matchAll(CLOSING)) {
    const ref = m[1];
    if (ref === undefined) continue;
    const hash = ref.indexOf("#");
    const repo = ref.slice(0, hash);
    const number = Number(ref.slice(hash + 1));
    if (!(number > 0)) continue;
    const key = repo.toLowerCase() + "#" + String(number);
    if (!out.has(key))
      out.set(key, { repo: repo === "" ? null : repo, number });
    if (out.size >= CLOSING_REFS) break;
  }
  return [...out.values()];
}
