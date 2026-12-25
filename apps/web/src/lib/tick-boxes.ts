// The boxes of a description's task lists, for whoever may edit it: each a button that ticks its line (githost#1078), as
// GitHub's do. For everybody else they stay as rendered, and look it (styles/content.css).
import { SUGGESTION_MARK } from "@githost/rest/bodies";
import { boxLines, boxOn } from "@githost/lib/task-boxes";
import { tickValue } from "./merge-asks.ts";

const BOX = /<input type="checkbox" disabled=""( checked="")?>/g;

const attr = (s: string): string =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/**
 * `html`, rendered from `text`, with its boxes as buttons of the form `form` (components/collab/TickForm.astro). Each is in
 * the label the engine made, whose words name it and press it. One whose line can't be told stays as it was.
 */
export function withTickBoxes(
  html: string,
  text: string,
  form: string,
): string {
  const lines = html.includes(SUGGESTION_MARK) ? undefined : boxLines(html);
  if (lines === undefined || [...html.matchAll(BOX)].length !== lines.length)
    return html;
  const written = text.split("\n");
  let i = 0;
  return html.replace(BOX, (as, checked: string | undefined) => {
    const line = lines[i++] ?? -1;
    const box = boxOn(written[line]);
    const done = checked !== undefined;
    return box === undefined || box.done !== done
      ? as
      : `<button type="submit" form="${form}" name="tick" value="${attr(tickValue({ ...box, line }))}" class="tick" role="checkbox" aria-checked="${String(done)}"></button>`;
  });
}
