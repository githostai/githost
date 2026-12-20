// A status's Markdown (lib/status-html.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  foldedWords,
  statusHtml,
  statusInTwo,
  statusWords,
} from "../src/lib/status-html.ts";

void test("bold, code, links and lists are drawn as in a comment", () => {
  assert.equal(
    statusHtml(
      "**Done:** `a.ts`, see [the docs](https://x.test/d).\nThen:\n\n- one\n- two",
    ),
    '<p><strong>Done:</strong> <code>a.ts</code>, see <a href="https://x.test/d" rel="nofollow noopener noreferrer">the docs</a>.<br>Then:</p>\n<ul><li>one</li>\n<li>two</li></ul>',
  );
  assert.equal(
    statusHtml("# Today\n\n```\na < b\n```"),
    '<p><strong>Today</strong></p>\n<pre tabindex="0"><code>a &lt; b</code></pre>',
  );
});

void test("what it names is linked in its prose, and not in code or a link's words", () => {
  const html = statusHtml(
    "On **my-org/my_repo#12** with @mona, not `my-org/my_repo#13` or [a/b#14](https://x.test/).",
    { within: "my-org/my_repo" },
  );
  assert.match(
    html,
    /<strong><a href="\/my-org\/my_repo\/issues\/12">#12<\/a><\/strong>/,
  );
  assert.match(html, /<a href="\/mona">@mona<\/a>/);
  assert.match(html, /<code>my-org\/my_repo#13<\/code>/);
  assert.equal(html.match(/<a /g)?.length, 3);
});

void test("a bare number is the home repository's only when the status names it first", () => {
  const home = { home: "a/b" };
  assert.match(statusHtml("**#3**, then *#4*", home), /issues\/3".*issues\/4"/);
  assert.doesNotMatch(statusHtml("c/d#1, then *#4*", home), /issues\/4"/);
});

void test("nothing in a status becomes markup of its own", () => {
  for (const said of [
    "<script>alert(1)</script>",
    "hi <img src=x onerror=alert(1)> there",
    "<div onclick='x'>\nhi\n</div>",
    "[go](javascript:alert(1)) [go](data:text/html,x)",
    '[go](https://x.test/"onmouseover="alert(1))',
    "![pic](https://x.test/p.png)",
    '```x" onload="y\n</code><script>\n```',
  ]) {
    const html = statusHtml(said);
    // Only the tags it draws, and only the attributes it writes.
    const left = html.replace(
      /<\/?(?:p|br|code|strong|a)>|<a href="[^"<>]*" rel="nofollow noopener noreferrer">|<pre tabindex="0">|<\/pre>/g,
      "",
    );
    assert.doesNotMatch(left, /[<>]/, html);
    assert.doesNotMatch(html, /href="(?:javascript|data):/i, html);
  }
  // With no folder of its own, a relative link has nowhere to go.
  assert.equal(statusHtml("[notes](docs/a.md)"), "<p>notes</p>");
  assert.equal(
    statusHtml("R&amp;D &copy; a & b"),
    "<p>R&amp;D &copy; a &amp; b</p>",
  );
});

void test("its point and the rest, cut without losing a word or a mark", () => {
  assert.deepEqual(statusInTwo("**Done: the page. It's** live.\n\n- next"), {
    lead: "<strong>Done: the page.</strong>",
    rest: "<p><strong> It&#39;s</strong> live.</p>\n<ul><li>next</li></ul>",
    leadWords: "Done: the page.",
    restWords: " It's live.\nnext",
  });
  // A stop inside code doesn't end the sentence.
  assert.equal(
    statusInTwo("Ran `a. B` twice. Good.").lead,
    "Ran <code>a. B</code> twice.",
  );
  assert.deepEqual(statusInTwo("First line\nsecond"), {
    lead: "First line",
    rest: "<p>second</p>",
    leadWords: "First line",
    restWords: "second",
  });
  assert.equal(statusInTwo("- a\n- b").lead, "");
  assert.equal(
    statusInTwo("## Where it stands\nAll merged.").lead,
    "Where it stands",
  );
  assert.deepEqual(statusInTwo(""), {
    lead: "",
    rest: "",
    leadWords: "",
    restWords: "",
  });
});

void test("what a folded status shows names only what a reader sees named", () => {
  const at = (before: number) =>
    foldedWords(
      statusInTwo(`On #7.\n\n${"a".repeat(before)} #1234 ${"b ".repeat(200)}`),
    );
  assert.match(at(20), /^On #7\.\n.*#1234 b/s);
  // Cut inside the number, it would name another issue.
  assert.doesNotMatch(at(196), /#1/);
  assert.doesNotMatch(at(300), /#1/);
  assert.equal(foldedWords(statusInTwo("On #7. And #8.")), "On #7.\n And #8.");
});

void test("a one-line row has the words alone", () => {
  assert.equal(
    statusWords(
      "**Done:** `a.ts`\n\n1. one [x](https://x.test)\n2. two\n\n```\ncode\n```",
    ),
    "Done: a.ts\none x\u00a0·\ntwo\u00a0·\ncode",
  );
  assert.equal(
    statusWords("- a\n  - b\n\n| S | N |\n| - | - |\n| x | 1 |"),
    "a\u00a0·\nb\u00a0·\nS N\u00a0·\nx 1",
  );
});

void test("marks nested past what can be drawn leave the words as typed, and never throw", () => {
  // 100,000 is past any stack; the others fit in one status.
  for (const deep of [
    `${">".repeat(100_000)} <b> a/b#1`,
    `${">".repeat(2_900)} <b> a/b#1`,
    `${"- ".repeat(1_400)}<b> a/b#1`,
    `${"1. > ".repeat(550)}<b> a/b#1`,
    `${"*".repeat(2_900)}<b> a/b#1`,
    `${"[".repeat(2_900)}<b> a/b#1`,
  ]) {
    for (const html of [statusHtml(deep), statusInTwo(deep).rest]) {
      assert.match(html, /&lt;b&gt;/);
      assert.doesNotMatch(html, /<b>/);
    }
    assert.match(statusWords(deep), /a\/b#1/);
  }
  const typed = statusHtml(`${">".repeat(100_000)} a/b#1`);
  assert.match(typed, /^<p>&gt;&gt;/);
  assert.match(typed, /<a href="\/a\/b\/issues\/1">/);
  // A few levels are drawn.
  assert.match(
    statusHtml("> > - a\n> >   - b"),
    /^<blockquote><blockquote><ul>/,
  );
});
