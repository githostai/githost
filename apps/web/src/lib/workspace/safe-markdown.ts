// Markdown drawn in the browser for the workspace (program#489): a file on the machine, and what an agent says.
import DOMPurify from "dompurify";
import { marked } from "marked";

/**
 * Markdown as HTML that's safe to show: DOMPurify after marked, and only images carried in the text itself (`data:`).
 * One pointing anywhere else would load from the viewer's browser, telling that host who is reading; it shows as its
 * alt text instead. A link to the web opens beside the workspace. Any other is to a file on the machine, which the
 * page's address doesn't lead to, so it stays as its words.
 */
export function safeMarkdown(text: string): string {
  const keep = (node: Element): void => {
    if (node.tagName === "A") {
      if (/^https?:\/\//i.test(node.getAttribute("href") ?? "")) {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      } else node.removeAttribute("href");
      return;
    }
    if (node.tagName !== "IMG") return;
    const src = node.getAttribute("src") ?? "";
    if (src.startsWith("data:image/")) return;
    node.replaceWith(document.createTextNode(node.getAttribute("alt") ?? ""));
  };
  DOMPurify.addHook("afterSanitizeAttributes", keep);
  try {
    return DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true }));
  } finally {
    DOMPurify.removeHook("afterSanitizeAttributes", keep);
  }
}
