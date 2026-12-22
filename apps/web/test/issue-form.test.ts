// A YAML issue form's answers (lib/repo/issue-form.ts): what it starts with, what's wrong with what was
// posted, and the Markdown GitHub writes for the same answers.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  answersAsText,
  issueBody,
  lineHtml,
  postedAnswers,
  startAnswers,
  wrongAnswers,
  type Field,
} from "../src/lib/repo/issue-form.ts";

const asked = (key: string, label: string, required = false) => ({
  key,
  id: key,
  label,
  description: "",
  required,
});
const FIELDS: readonly Field[] = [
  { type: "markdown", text: "Read this first." },
  {
    type: "input",
    ...asked("where", "Which light?", true),
    placeholder: "",
    value: "Pier 1",
    minLength: 4,
    render: "",
  },
  {
    type: "textarea",
    ...asked("log", "Log"),
    placeholder: "",
    value: "",
    minLength: 0,
    render: "shell",
  },
  {
    type: "dropdown",
    ...asked("seen", "Seen from", true),
    options: ["Pier, north", "Boat", "Shore"],
    multiple: true,
    chosen: null,
  },
  {
    type: "dropdown",
    ...asked("state", "State"),
    options: ["Out", "Dim"],
    multiple: false,
    chosen: 1,
  },
  {
    type: "checkboxes",
    ...asked("terms", "Before you send"),
    options: [
      { label: "I **looked**", required: true },
      { label: "I waited", required: false },
    ],
  },
  { type: "upload", ...asked("title", "A picture") },
];
const form = (pairs: readonly (readonly [string, string])[]): FormData => {
  const f = new FormData();
  for (const [k, v] of pairs) f.append(`answer.${k}`, v);
  return f;
};

void describe("an issue form's answers", () => {
  void it("start as the form says, or as a link does by a field's id", () => {
    const own = startAnswers(FIELDS);
    assert.deepEqual(own.get("where"), ["Pier 1"]);
    assert.deepEqual(own.get("seen"), []);
    assert.deepEqual(own.get("state"), ["Dim"]);
    const link = startAnswers(
      FIELDS,
      new URLSearchParams({
        where: "Pier 4",
        seen: "Shore,Boat",
        state: "Gone",
        title: "Mine",
      }),
    );
    assert.deepEqual(link.get("where"), ["Pier 4"]);
    assert.deepEqual(link.get("seen"), ["Boat", "Shore"]);
    // Not one of its options: the form's own.
    assert.deepEqual(link.get("state"), ["Dim"]);
    // `title` is the issue's own.
    assert.deepEqual(link.get("title"), [""]);
    assert.deepEqual(
      startAnswers(FIELDS, new URLSearchParams({ seen: "Pier, north" })).get(
        "seen",
      ),
      ["Pier, north"],
    );
  });

  void it("become a heading for each question, with GitHub's words for no answer", () => {
    const answers = postedAnswers(
      FIELDS,
      form([
        ["where", " Pier 4 "],
        ["log", "one\r\n```\r\ntwo\r\n"],
        ["seen", "Boat"],
        ["seen", "Pier, north"],
        ["seen", "Nowhere"],
        ["state", ""],
        ["terms", "I **looked**"],
        ["terms", "Something else"],
      ]),
    );
    assert.equal(wrongAnswers(FIELDS, answers).size, 0);
    assert.equal(
      issueBody(FIELDS, answers),
      "### Which light?\n\nPier 4\n\n### Log\n\n````shell\none\n```\ntwo\n````\n\n### Seen from\n\nPier, north, Boat\n\n" +
        "### State\n\n_No response_\n\n### Before you send\n\n- [x] I **looked**\n- [ ] I waited\n\n### A picture\n\n_No response_",
    );
  });

  void it("leave an empty code block for a question shown as code, as GitHub does", () => {
    assert.match(
      issueBody(FIELDS, postedAnswers(FIELDS, form([["log", " \n"]]))),
      /### Log\n\n```shell\n\n```\n\n### Seen from\n\n_No response_\n/,
    );
  });

  void it("say what's wrong with each", () => {
    const wrong = wrongAnswers(
      FIELDS,
      postedAnswers(FIELDS, form([["where", "ab"]])),
    );
    assert.deepEqual(Object.fromEntries(wrong), {
      where: "Write at least 4 characters.",
      seen: "Choose at least one.",
      terms: "Tick every box marked required.",
    });
    assert.equal(
      wrongAnswers(FIELDS, postedAnswers(FIELDS, form([["where", " "]]))).get(
        "where",
      ),
      "Fill this in.",
    );
  });

  void it("are kept as text when the form is gone", () => {
    const f = form([
      ["where", "Pier 4"],
      ["log", " "],
      ["seen", "Boat"],
      ["seen", "Shore"],
    ]);
    f.append("title", "Mine");
    assert.equal(
      answersAsText(f),
      "### where\n\nPier 4\n\n### seen\n\nBoat, Shore",
    );
  });

  void it("put a rendered line in a label, and nothing longer", () => {
    assert.equal(
      lineHtml('<p dir="auto">I <strong>looked</strong></p>\n'),
      "I <strong>looked</strong>",
    );
    assert.equal(lineHtml("<p>One</p>\n<p>Two</p>"), undefined);
    assert.equal(lineHtml("<ul><li>One</li></ul>"), undefined);
  });
});
