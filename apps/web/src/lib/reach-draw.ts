// In the browser: how a line about an agent (lib/reach.ts) is drawn.
import type { Piece } from "./reach";

/** One piece as it's drawn: words, a link, or a moment, linked or not. */
export function draw(p: Piece): Node {
  let inner: Node = document.createTextNode(p.text);
  if (p.at !== undefined) {
    const t = document.createElement("time");
    t.dateTime = p.at;
    t.dataset["f"] = "relative";
    inner = t;
  }
  if (p.href === undefined && p.cls === undefined) return inner;
  const e = document.createElement(p.href === undefined ? "span" : "a");
  if (e instanceof HTMLAnchorElement && p.href !== undefined) e.href = p.href;
  if (p.cls !== undefined) e.className = p.cls;
  e.append(inner);
  return e;
}
