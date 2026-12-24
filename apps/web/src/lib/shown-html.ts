// The engine's rendered Markdown as a page shows it (githost#1006): hidden letters marked where they stand, and what the
// rendering leaves out, said beside it (HiddenText.astro). An agent reads the text as it was written.
import { leftOutOf } from "@githost/lib/left-out";
import { markedProse } from "./unseen-in-code.ts";

export interface Shown {
  readonly html: string;
  /** Each part of the text that isn't in `html`, as it was written. */
  readonly leftOut: readonly string[];
}

export function shownHtml(rendered: string): Shown {
  const { html, words } = leftOutOf(rendered);
  return { html: markedProse(html), leftOut: words };
}
