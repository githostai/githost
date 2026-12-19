// The checklist in an issue's Markdown: naming the issue an item was promoted to.

/** An unticked checklist item: its list marker, and its text. */
const UNTICKED = /^(\s*(?:[-*+]|\d+[.)])\s+)\[ \]\s+(.*?)\s*$/;
/** A fenced code block's opening or closing line. */
const FENCE = /^\s{0,3}(```|~~~)/;

/**
 * `body` with its first unticked item reading `item` (`- [ ] item`, compared trimmed) naming the
 * issue it became: `- item (#12)`, which renders as a link to it. No box, as that issue carries its
 * own state. Fenced code is skipped. Undefined when there's no such item.
 */
function numberItem(
  body: string,
  item: string,
  number: number,
): string | undefined {
  const lines = body.split("\n");
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] ?? "";
    if (FENCE.test(l)) fenced = !fenced;
    if (fenced) continue;
    const m = UNTICKED.exec(l);
    if (m === null || m[2] !== item.trim()) continue;
    lines[i] =
      (m[1] ?? "") +
      m[2] +
      " (#" +
      String(number) +
      ")" +
      (l.endsWith("\r") ? "\r" : "");
    return lines.join("\n");
  }
  return undefined;
}

export { numberItem };
