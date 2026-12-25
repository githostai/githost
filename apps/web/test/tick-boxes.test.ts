import assert from "node:assert/strict";
import { test } from "node:test";
import { tickOf } from "../src/lib/merge-asks.ts";
import { withTickBoxes } from "../src/lib/tick-boxes.ts";

const OPEN = '<input type="checkbox" disabled="">';
const DONE = '<input type="checkbox" disabled="" checked="">';
const li = (box: string, words: string) =>
  `<li><label>${box} ${words}</label></li>`;
const TEXT = 'Do:\n\n- [ ] Say "hi" & <b>go</b>\n- [x] Rest';
const HTML = `<ul>${li(OPEN, 'Say "hi" &amp; <b>go</b>')}${li(DONE, "Rest")}</ul>`;

void test("each box is a button that says its line, its words and what a press does", () => {
  const html = withTickBoxes(
    `${HTML}<!--githost:boxes 2,3-->`,
    TEXT,
    "tick-body",
  );
  assert.equal(html.includes("<input"), false);
  assert.deepEqual(
    [
      ...html.matchAll(
        /value="([^"]*)" class="tick" role="checkbox" aria-checked="(\w+)"/g,
      ),
    ].map((m) => [
      tickOf(
        (m[1] ?? "")
          .replaceAll("&quot;", '"')
          .replaceAll("&lt;", "<")
          .replaceAll("&gt;", ">")
          .replaceAll("&amp;", "&"),
      ),
      m[2],
    ]),
    [
      [{ done: true, line: 2, text: 'Say "hi" & <b>go</b>' }, "false"],
      [{ done: false, line: 3, text: "Rest" }, "true"],
    ],
  );
});

void test("where a box's line can't be told, it stays as it was", () => {
  for (const mark of [
    "",
    "<!--githost:boxes 2-->",
    "<!--githost:boxes 0,1-->",
    // The text isn't the one that was rendered.
    "<!--githost:boxes 3,2-->",
    "<!--githost:suggestion--><!--githost:boxes 2,3-->",
  ])
    assert.equal(withTickBoxes(HTML + mark, TEXT, "tick-body"), HTML + mark);
});
