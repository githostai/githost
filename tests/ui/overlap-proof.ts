// What overlapRule (rule.ts) must catch and must let be, as one page each way. The gate runs it in
// every engine before it measures a page (run.ts), so a check that has stopped seeing its own fault
// fails the run instead of passing every page.
import type { Page } from "playwright-core";
import { overlapRule } from "./rule.ts";

const CSS = `<style>body { margin: 20px; font: 14px/1.5 sans-serif; width: 600px; } div { margin-bottom: 40px; }</style>`;

/** Each draws words over other words. */
const FAULTS: Record<string, string> = {
  "a label under a button": `<div style="position:relative;height:30px">Branch name<button style="position:absolute;left:40px;top:0">Change it</button></div>`,
  "a chip over a title": `<div style="position:relative;width:200px">Implement reverse geocoding<span style="position:absolute;left:60px;top:0">draft</span></div>`,
  "a truncation that spills into the next column": `<div style="display:grid;grid-template-columns:80px 1fr;white-space:nowrap"><span>A name too long for it</span><span>Two days ago</span></div>`,
  "a heading pulled down over its paragraph": `<div><h2 style="margin:0 0 -24px">A heading</h2><p style="margin:0">What it introduces</p></div>`,
};

/** Each looks near it and reads well. */
const FINE: Record<string, string> = {
  "a truncation that holds": `<div style="display:grid;grid-template-columns:80px 1fr;white-space:nowrap"><span style="overflow:hidden;text-overflow:ellipsis">A name too long for it</span><span>Two days ago</span></div>`,
  "words for screen readers": `<div style="position:relative">Merged<span style="position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap">by rhea</span> today</div>`,
  "lines set tight": `<div style="width:120px;font-size:32px;line-height:1">Two <b>tight</b> <i>lines of</i> <b>words here</b></div>`,
  "a hidden panel": `<div style="position:relative">Shown<span style="position:absolute;left:0;visibility:hidden">Hidden</span><span style="position:absolute;left:0;opacity:0">Unseen</span></div>`,
  "an open panel over the page": `<details open style="position:relative"><summary>Menu</summary><div style="position:absolute;left:0;background:#fff">A menu's item</div></details><p>Words the panel covers</p>`,
  "layered on purpose": `<div style="position:relative">A drawn scene<span data-ui-layered style="position:absolute;left:0">its caption</span></div>`,
};

/** What's wrong with the check itself: a fault it misses, or a fair page it flags. Empty when it's sound. */
export async function overlapProof(page: Page): Promise<string[]> {
  const wrong: string[] = [];
  for (const [name, html] of Object.entries(FAULTS)) {
    await page.setContent(CSS + html);
    if ((await page.evaluate(overlapRule, {})).length === 0)
      wrong.push(`overlapRule misses ${name}`);
  }
  for (const [name, html] of Object.entries(FINE)) {
    await page.setContent(CSS + html);
    for (const v of await page.evaluate(overlapRule, {}))
      wrong.push(`overlapRule flags ${name}: ${v.selector} ${v.text}`);
  }
  return wrong;
}
