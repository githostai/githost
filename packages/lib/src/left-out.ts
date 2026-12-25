// What a rendered text leaves its reader without: an HTML comment, a link definition nothing uses, the block at a
// file's start. An agent reads the text as it was written, so its person is told of these (githost#1006). The engine
// says them after the HTML (crates/engine/src/markdown.rs left_out), as JSON whose `<`, `>`, `&` and `-` are escaped,
// so nothing that searches the HTML finds a tag in it. The sanitizer drops every comment a writer makes: it's ours.

import { withoutBoxLines } from "./task-boxes.ts";

const LEFT_OUT = "<!--githost:left-out ";
const MARK = /<!--githost:left-out ([^>]*)-->/g;

/** `html` without what the engine says after it, and what it says it leaves out: each part as it was written, in order. */
function leftOutOf(rendered: string): {
  readonly html: string;
  readonly words: readonly string[];
} {
  const html = withoutBoxLines(rendered);
  if (!html.includes(LEFT_OUT)) return { html, words: [] };
  const words: string[] = [];
  const rest = html.replace(MARK, (_whole, json: string) => {
    const said: unknown = JSON.parse(json);
    if (Array.isArray(said))
      for (const w of said) if (typeof w === "string") words.push(w);
    return "";
  });
  return { html: rest, words };
}

export { LEFT_OUT, leftOutOf };
