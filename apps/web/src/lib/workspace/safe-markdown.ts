// Markdown drawn in the browser for the workspace (program#489): a file on the machine, and what an agent says.
import DOMPurify from "dompurify";
import { marked } from "marked";

/**
 * What Markdown may draw, by name: anything else goes, its words kept. DOMPurify alone stops scripts and lets through
 * much that loads from another host (`srcset`, `<source>`, `poster`, `background`, SVG's images, any `style`), so what's
 * allowed is listed, and nothing on the list loads anything but an image's `src`, which is looked at below.
 */
const TAGS = [
  ..."h1 h2 h3 h4 h5 h6 p br hr div span center a img input".split(" "),
  ..."b strong i em s del ins u mark small sub sup q cite abbr".split(" "),
  ..."code pre kbd samp var blockquote ul ol li dl dt dd".split(" "),
  ..."table caption thead tbody tfoot tr th td details summary".split(" "),
];
const ATTRIBUTES =
  "href src alt title width height align valign colspan rowspan start reversed type checked disabled open lang dir".split(
    " ",
  );

/**
 * Markdown as HTML that's safe to show: DOMPurify after marked, and only images carried in the text itself (`data:`).
 * One pointing anywhere else would load from the viewer's browser, telling that host who is reading; it shows as its
 * alt text instead. A link to the web opens beside the workspace. Any other is to a file on the machine, which the
 * page's address doesn't lead to, so it stays as its words.
 *
 * `pictures`: `beside`, for a file whose page reads the pictures beside it from the machine (Drawn.tsx). Each is left
 * with no `src`, and `data-file` as the text named it.
 */
export function safeMarkdown(
  text: string,
  pictures: "none" | "beside" = "none",
): string {
  const keep = (node: Element): void => {
    if (node.tagName === "A") {
      if (/^https?:\/\//i.test(node.getAttribute("href") ?? "")) {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      } else node.removeAttribute("href");
      return;
    }
    // A task's box, which nobody ticks here. An input of any other kind is a control, or an image.
    if (node.tagName === "INPUT") {
      node.removeAttribute("src");
      if (node.getAttribute("type") !== "checkbox") node.remove();
      else node.setAttribute("disabled", "");
      return;
    }
    if (node.tagName !== "IMG") {
      node.removeAttribute("src");
      return;
    }
    const src = node.getAttribute("src") ?? "";
    if (/^data:image\//i.test(src)) return;
    if (pictures === "beside" && !/^([a-z][a-z\d+.-]*:|[/\\])/i.test(src)) {
      node.setAttribute("data-file", src);
      node.removeAttribute("src");
      return;
    }
    node.replaceWith(document.createTextNode(node.getAttribute("alt") ?? ""));
  };
  DOMPurify.addHook("afterSanitizeAttributes", keep);
  try {
    return DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true }), {
      ALLOWED_TAGS: TAGS,
      ALLOWED_ATTR: ATTRIBUTES,
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
    });
  } finally {
    DOMPurify.removeHook("afterSanitizeAttributes", keep);
  }
}
