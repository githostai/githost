// What an agent is asked when its person wants a merged change put online (lib/ask-online.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  answered,
  askOnline,
  type ToPutOnline,
} from "../src/lib/ask-online.ts";

const byHand = {
  file: "online.yml",
  page: "https://githost.example/ada/shop/actions/workflows/online.yml",
  byHand: true,
};
const hours: ToPutOnline = {
  origin: "https://githost.example",
  repo: "ada/shop",
  pull: { number: 9, title: "Saturday hours" },
  commit: "3".repeat(40),
  branch: "main",
  environment: "production",
  workflow: byHand,
  site: "https://shop.example",
  others: [],
};
const asked = (over: Partial<ToPutOnline> = {}) => {
  const words = askOnline({ ...hours, ...over });
  assert.ok(words !== undefined);
  return words;
};

void test("the person asks in their own words, and githost says how, what to wait for and where the site is", () => {
  const { person, githost } = asked();
  assert.equal(
    person,
    "“Saturday hours” (#9) is merged. Please put it online.",
  );
  assert.match(
    githost,
    /`gh workflow run online\.yml --ref main -R githost\.example\/ada\/shop`/,
  );
  assert.match(githost, /Nothing else on `main` is waiting/);
  assert.doesNotMatch(githost, /keep one/);
  assert.ok(
    githost.includes(
      `\`watch\` with \`repo\`: "ada/shop", \`live\`: "${"3".repeat(40)}", an \`id\` and a \`why\``,
    ),
  );
  assert.match(githost, /The site is https:\/\/shop\.example\./);
  assert.match(githost, /a step on #9, take it off/);
  assert.match(githost, /can, here: https:\/\/githost\.example\/ada\/shop\//);
});

void test("what goes out with it is in what the person asks, and in what the agent is to report", () => {
  const all = ["Prices", "Phone", "Map", "Lamps", "Bread"];
  for (const [others, names, words] of [
    [all.slice(0, 1), "“Prices”", "1 other change"],
    [all.slice(0, 2), "“Prices” and “Phone”", "2 other changes"],
    [all.slice(0, 3), "“Prices”, “Phone”, and “Map”", "3 other changes"],
    [
      all.slice(0, 4),
      "“Prices”, “Phone”, “Map”, and 1 other change",
      "4 other changes",
    ],
    [all, "“Prices”, “Phone”, “Map”, and 2 other changes", "5 other changes"],
    [
      undefined,
      "whatever else is merged there",
      "whatever else is merged there",
    ],
  ] as const) {
    const { person, githost } = asked({ others });
    assert.ok(person.endsWith(`Please put it online, with ${names}.`), person);
    assert.ok(
      githost.includes(
        `everything on \`main\` online: this change and ${words}. Say so`,
      ),
      githost,
    );
    // Without it, an agent that kept one back told nobody that it still has to go on (githost#1136).
    assert.match(githost, /keep one of them back, .* on its own pull request/);
  }
});

void test("a place that isn't production is named, to the agent and in what it waits for", () => {
  const { person, githost } = asked({ environment: "shop-site" });
  assert.match(person, /Please put it online, on shop-site\.$/);
  assert.match(githost, /`environment`: "shop-site", an `id` and a `why`/);
  assert.doesNotMatch(
    asked({ environment: "Production" }).githost,
    /`environment`/,
  );
});

void test("with no address, the agent is told not to go looking for one", () => {
  const { githost } = asked({ site: undefined });
  assert.match(githost, /githost doesn't know the site's address/);
  assert.doesNotMatch(githost, /The site is/);
});

void test("nothing is asked where the agent can't put it online by starting something", () => {
  assert.equal(askOnline({ ...hours, workflow: undefined }), undefined);
  assert.equal(
    askOnline({ ...hours, workflow: { ...byHand, byHand: false } }),
    undefined,
  );
});

void test("whoever asked for it to go online didn't say not yet, and githost's part isn't quoted as theirs (githost#1136)", () => {
  const { githost } = asked({ others: ["Prices"] });
  const own = "Put the hours online.\n\nNot the prices, please.";
  assert.deepEqual(
    answered({ verdict: "not_yet", reason: `${own}\n\n${githost}` }),
    { did: "asked for it to go online", words: own },
  );
  assert.deepEqual(answered({ verdict: "not_yet", reason: own }), {
    did: "said not yet",
    words: own,
  });
  assert.deepEqual(answered({ verdict: "done", reason: "" }), {
    did: "called it done",
    words: "",
  });
});
