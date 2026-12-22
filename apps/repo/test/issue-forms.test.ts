// A YAML issue form read from its file's text (issue-forms.ts): what it offers, and why one is left out.
import { describe, expect, it } from "vitest";
import { MAX_FIELDS, formOf } from "../src/issues/issue-forms.ts";

const form = (body: string): string =>
  "name: Light\ndescription: One that's out\nbody:\n" + body;
const why = (text: string): string => {
  const f = formOf(text);
  return "why" in f ? f.why : "offered";
};
const input = (label: string, id?: string): string =>
  `  - type: input\n${id === undefined ? "" : `    id: ${id}\n`}    attributes:\n      label: ${label}\n`;

describe("an issue form", () => {
  it("has every kind of field, its scalars as they're written", () => {
    const f = formOf(
      `name: Light
description: One that's out
title: "[light] "
labels: bug, dock
type: Bug
body:
  - type: markdown
    attributes:
      value: "# Before you start"
  - type: input
    id: where
    attributes:
      label: Which   light?
      placeholder: Pier 4
    validations:
      required: true
      min_length: 3
  - type: textarea
    attributes:
      label: Log output
      render: shell
  - type: dropdown
    attributes:
      label: Version
      options: [1.0, 1.10, yes]
      default: 1
      multiple: true
  - type: checkboxes
    attributes:
      label: Before you send
      options:
        - label: I **looked**
          required: true
        - label: I waited
  - type: upload
    attributes:
      label: A picture
`,
    );
    const asked = { id: null, description: "", required: false };
    expect(f).toEqual({
      name: "Light",
      about: "One that's out",
      title: "[light] ",
      labels: "bug, dock",
      assignees: undefined,
      type: "Bug",
      fields: [
        { type: "markdown", text: "# Before you start" },
        {
          type: "input",
          key: "where",
          id: "where",
          label: "Which light?",
          description: "",
          required: true,
          placeholder: "Pier 4",
          value: "",
          minLength: 3,
          render: "",
        },
        {
          ...asked,
          type: "textarea",
          key: "log-output",
          label: "Log output",
          placeholder: "",
          value: "",
          minLength: 0,
          render: "shell",
        },
        {
          ...asked,
          type: "dropdown",
          key: "version",
          label: "Version",
          options: ["1.0", "1.10", "yes"],
          multiple: true,
          chosen: 1,
        },
        {
          ...asked,
          type: "checkboxes",
          key: "before-you-send",
          label: "Before you send",
          options: [
            { label: "I **looked**", required: true },
            { label: "I waited", required: false },
          ],
        },
        { ...asked, type: "upload", key: "a-picture", label: "A picture" },
      ],
    });
  });

  it("is left out with the first thing wrong, its field counted from 1", () => {
    expect(why("name: [")).toMatch(/^doesn't parse: /);
    expect(why("just text")).toBe("isn't a map of settings");
    expect(why("name: X\nbody: []")).toBe("needs a name and a description");
    expect(why("name: X\ndescription: Y\n")).toBe(
      "needs a body with a field in it",
    );
    expect(
      why(form("  - type: markdown\n    attributes:\n      value: hi\n")),
    ).toBe("needs a field to fill in, besides its text");
    expect(why(form(input("A") + "  - type: slider\n"))).toBe(
      "field 2 needs a label",
    );
    expect(
      why(form("  - type: slider\n    attributes:\n      label: A\n")),
    ).toBe('field 1 is a "slider", which isn\'t a kind of field');
    expect(why(form("  - attributes:\n      label: A\n"))).toBe(
      "field 1 needs a type",
    );
    expect(why(form(input("A", "a b")))).toBe(
      "field 1 has an id with something besides letters, digits, - and _",
    );
    expect(why(form(input("What now?") + input("What, now")))).toBe(
      "fields 1 and 2 need different ids, or labels that differ by more than punctuation",
    );
    expect(why(form(input("What now?") + input("What, now", "b")))).toBe(
      "offered",
    );
    expect(why(form(input("'?!'")))).toBe(
      "field 1 needs an id, since its label has no letter or digit",
    );
    const drop = (options: string, more = ""): string =>
      form(
        `  - type: dropdown\n    attributes:\n      label: A\n      options: ${options}\n${more}`,
      );
    expect(why(drop("[]"))).toBe("field 1 needs options");
    expect(why(drop("[a, a]"))).toBe("field 1 has the same option twice");
    expect(why(drop("[a, None]"))).toMatch(/has an option "None"/);
    expect(why(drop("[a]", "      default: 1\n"))).toBe(
      "field 1 has a default past its last option",
    );
    expect(
      why(
        form(
          Array.from({ length: MAX_FIELDS + 1 }, (_, i) =>
            input("Q" + String(i)),
          ).join(""),
        ),
      ),
    ).toBe("has more than 100 fields");
  });
});
