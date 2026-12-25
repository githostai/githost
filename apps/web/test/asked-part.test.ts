// What the answer box shows of the comment it answers (lib/asked-part.ts, githost#1089).
import assert from "node:assert/strict";
import { test } from "node:test";
import { askedPart } from "../src/lib/asked-part.ts";

const PLAN = `<h2>What I understood</h2>\n<p>${"You'd like a page for the bakery. ".repeat(12)}</p>`;
const LIST =
  "<ol>\n<li>One page, with the hours</li>\n<li>Two, with a <em>menu</em></li>\n</ol>";

void test("a plan that asks at its end shows the question and its choices, and not what it opens with", () => {
  // The choices first, then what the agent would take and the question, as githost#1089's newcomer met it.
  const which =
    "<p>I'd take the first. Which one do you want, and shall I go ahead?</p>";
  assert.equal(
    askedPart(
      `${PLAN}\n<h2>What you could have</h2>\n<p>There are two ways:</p>\n${LIST}\n${which}`,
    ),
    `<p>There are two ways:</p>\n${LIST}\n${which}`,
  );
  // The question first, then its choices, and all that's said after them.
  const asks = "<p><strong>Which one?</strong></p>";
  assert.equal(
    askedPart(`${PLAN}\n${asks}\n${LIST}\n<p>I'll wait for you.</p>`),
    `${asks}\n${LIST}\n<p>I'll wait for you.</p>`,
  );
  // A heading leads into them too, without the address it has where the comment stands.
  assert.equal(
    askedPart(`${PLAN}\n<h2 id="ways" dir="auto">Ways</h2>\n${LIST}\n${which}`),
    `<h2 dir="auto">Ways</h2>\n${LIST}\n${which}`,
  );
  // As a heading, and with no choices at all.
  assert.equal(
    askedPart(`${PLAN}\n<h3>Shall I start?</h3>\n<p>It takes a while.</p>`),
    "<h3>Shall I start?</h3>\n<p>It takes a while.</p>",
  );
  // Two questions: both, from the first, which is the one Home may quote.
  const two = `<p>May neighbors see who reserved?</p>\n<p>One more thing.</p>\n${asks}\n${LIST}`;
  assert.equal(askedPart(`${PLAN}\n${two}`), two);
});

void test("a list under another heading isn't what the question chooses from", () => {
  assert.equal(
    askedPart(
      `${PLAN}\n${LIST}\n<h2>One thing</h2>\n<p>Is Monday a day off?</p>`,
    ),
    "<p>Is Monday a day off?</p>",
  );
});

void test("a short comment is shown whole, and a long one that asks nothing isn't shown", () => {
  assert.equal(
    askedPart(`<p>Tell me which.</p>\n${LIST}`),
    `<p>Tell me which.</p>\n${LIST}`,
  );
  assert.equal(askedPart(PLAN), undefined);
  // An address with a question mark, and code, ask nothing.
  assert.equal(
    askedPart(
      `${PLAN}\n<p><a href="/x?page=2">The list</a></p>\n<pre><code>a ? b : c ?</code></pre>`,
    ),
    undefined,
  );
  assert.equal(askedPart(""), undefined);
});
