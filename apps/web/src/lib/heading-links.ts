import { ICONS } from "../components/icons.ts";

/**
 * Rendered Markdown whose headings each link to themselves, so a reader can copy a link to a section,
 * as on GitHub: a README, a file, a wiki page, the docs. The link follows the heading's words, and
 * content.css shows it on hover and focus. Not for conversations: two comments may use one heading,
 * and an id says one place only while it's the page's only one.
 *
 * The heading is still named by its words alone, not its link's. A heading without an id, or inside a
 * link already, stays as written.
 *
 * It reads tags by their text, which is safe on the engine's output only because the engine escapes
 * `<`, `>` and `"` inside attributes (crates/engine/src/markdown.rs, whose test holds it).
 */
export function headingLinks(html: string): string {
  let inLink = false;
  return html.replace(
    /<a(?=[\s>])[^>]*>|<\/a>|<h([1-6])(\s[^>]*)>([\s\S]*?)<\/h\1>/g,
    (whole: string, level?: string, attrs?: string, words?: string) => {
      if (level === undefined || attrs === undefined || words === undefined) {
        inLink = whole !== "</a>";
        return whole;
      }
      const id = /\sid="([^"]+)"/.exec(attrs)?.[1];
      if (id === undefined || inLink) return whole;
      const text = words
        .replace(/<[^>]+>/g, "")
        .replace(/\s+/g, " ")
        .replace(/"/g, "&quot;")
        .trim();
      const name = text === "" ? "Link to this heading" : `Link to ${text}`;
      const named = text === "" ? "" : ` aria-labelledby="name:${id}"`;
      return (
        `<h${level}${attrs}${named}><span id="name:${id}">${words}</span>` +
        `<a class="heading-link" href="#${id}" aria-label="${name}">` +
        `<svg class="octicon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false">${ICONS.link}</svg>` +
        `</a></h${level}>`
      );
    },
  );
}
