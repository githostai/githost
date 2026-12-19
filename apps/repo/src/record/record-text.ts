// A role's file as text: its front matter, read as Claude Code's own agent files name theirs; and an
// ordinary issue's checklist item made a link to the issue it became.
import type * as Record_ from "./record.ts";

const FRONT_KEYS = 50;
const VALUE_CHARS = 500;

/** At most `n` characters, with "…" when cut. */
function truncateChars(s: string, n: number): string {
  // Code points, as Rust's chars are (not grapheme clusters).
  const cs = Array.from(s);
  return cs.length > n ? `${cs.slice(0, n).join("")}…` : s;
}
const unquoted = (s: string): string =>
  s.length >= 2 &&
  ((s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'")))
    ? s.slice(1, -1)
    : s;

/**
 * A file's front matter and the rest, read exactly as the engine's `front_matter` reads it: top-level
 * strings, `[a, b]` and `- item` lists; nested maps, inline maps and block scalars skipped; at most
 * FRONT_KEYS keys of VALUE_CHARS characters; a bare key with no items an empty list, unless
 * indented lines under it make it a map (skipped).
 */
function frontMatter(text: string): { front: Record_.Front; body: string } {
  const out: Record<string, string | string[]> = {};
  const rest = text.startsWith("---\n")
    ? text.slice(4)
    : text.startsWith("---\r\n")
      ? text.slice(5)
      : undefined;
  if (rest === undefined) return { front: {}, body: text };
  const found = rest.indexOf("\n---");
  const end = found >= 0 ? found + 1 : rest.startsWith("---") ? 0 : -1;
  if (end < 0) return { front: {}, body: text };
  const nl = rest.indexOf("\n", end);
  const bodyAt = nl < 0 ? rest.length : nl + 1;
  let listKey: string | undefined;
  const lines = rest.slice(0, end).split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    const l = line.trimEnd();
    if (l.trim() === "" || l.trimStart().startsWith("#")) continue;
    const start = l.trimStart();
    if (start.startsWith("- ") && (l.startsWith(" ") || l.startsWith("-"))) {
      const list = listKey === undefined ? undefined : out[listKey];
      if (Array.isArray(list))
        list.push(truncateChars(unquoted(start.slice(2).trim()), VALUE_CHARS));
      continue;
    }
    if (l.startsWith(" ") || l.startsWith("\t")) {
      // Nested: not ours, and a bare key above it opened a map, not an empty list.
      const open = listKey === undefined ? undefined : out[listKey];
      if (listKey !== undefined && Array.isArray(open) && open.length === 0)
        delete out[listKey];
      listKey = undefined;
      continue;
    }
    listKey = undefined;
    const at = l.indexOf(":");
    if (at < 0) continue;
    const k = l.slice(0, at).trim();
    const v = l.slice(at + 1).trim();
    if (k === "" || Object.keys(out).length >= FRONT_KEYS) continue;
    if (v === "") {
      out[k] = [];
      listKey = k;
    } else if (v.startsWith("[") && v.endsWith("]")) {
      out[k] = v
        .slice(1, -1)
        .split(",")
        .map((x) => unquoted(x.trim()))
        .filter((x) => x !== "")
        .map((x) => truncateChars(x, VALUE_CHARS));
    } else if (!"|>{&*!".includes(v.charAt(0))) {
      out[k] = truncateChars(unquoted(v), VALUE_CHARS);
    }
  }
  // A key with no value and no items under it is kept as an empty list.
  return { front: out, body: rest.slice(Math.min(bodyAt, rest.length)) };
}

/** An unticked checklist item: its list marker, and its text. */
const UNTICKED = /^(\s*(?:[-*+]|\d+[.)])\s+)\[ \]\s+(.*?)\s*$/;
/** A fenced code block's opening or closing line. */
const FENCE = /^\s{0,3}(```|~~~)/;

/**
 * `text` from `start` on with its first unticked checklist item reading `item` (`- [ ] item`,
 * compared trimmed) made a plain list item reading `as(item)`: no box, as the child it names carries
 * its own state. Fenced code is skipped. Undefined when there's no such item.
 */
function replaceItem(
  text: string,
  start: number,
  item: string,
  as: (item: string) => string,
): string | undefined {
  const lines = text.slice(start).split("\n");
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] ?? "";
    if (FENCE.test(l)) fenced = !fenced;
    if (fenced) continue;
    const m = UNTICKED.exec(l);
    if (m === null || m[2] !== item.trim()) continue;
    lines[i] = (m[1] ?? "") + as(m[2]) + (l.endsWith("\r") ? "\r" : "");
    return text.slice(0, start) + lines.join("\n");
  }
  return undefined;
}

/** An issue's item naming the issue it became: `- item (#12)`, which renders as a link to it. */
function numberItem(
  body: string,
  item: string,
  number: number,
): string | undefined {
  return replaceItem(
    body,
    0,
    item,
    (words) => words + " (#" + String(number) + ")",
  );
}

export { frontMatter, numberItem };
