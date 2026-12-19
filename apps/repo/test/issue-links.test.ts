// An issue file's links to other issue files, as references (issue-links.ts).
import { describe, expect, it } from "vitest";
import * as IssueLinks from "../src/issues/issue-links.ts";

const NUMBERS: Readonly<Record<string, number>> = {
  "acme/atlas/issues/launch.md": 3,
  "acme/atlas/projects/maps/issues/tiles.md": 12,
  "acme/atlas/projects/maps/issues/leftovers.md": 13,
  "acme/atlas/projects/search/issues/ranking.md": 21,
  "acme/atlas/projects/search/issues/leftovers.md": 22,
  "acme/tools/issues/release.md": 7,
};

/** `text` in the file at `path` of acme/atlas, linked. */
const link = (text: string, path = "projects/maps/issues/zoom.md"): string =>
  IssueLinks.linkIssues(
    text,
    { repo: "acme/atlas", path },
    (repo, file) => NUMBERS[repo + "/" + file],
  );

describe("a path standing alone", () => {
  it("is found from the repository's root, with or without its slash", () => {
    expect(
      link(
        "See projects/search/issues/ranking.md and /projects/search/issues/ranking.md.",
      ),
    ).toBe("See #21 and #21.");
  });

  it("is found from the file's own folder", () => {
    expect(link("After tiles.md, ./tiles.md and ../issues/tiles.md")).toBe(
      "After #12, #12 and #12",
    );
  });

  it("is found from the project's folder", () => {
    expect(link("Waits for issues/tiles.md.")).toBe("Waits for #12.");
  });

  it("is the file beside it when two projects have one of that name", () => {
    expect(link("leftovers.md")).toBe("#13");
    expect(link("leftovers.md", "projects/search/issues/ranking.md")).toBe(
      "#22",
    );
  });

  it("in a comment is found from the comment's folder, and beside its issue", () => {
    const comment = "projects/maps/issues/zoom/2026-12-14-scout.md";
    expect(link("../tiles.md, or tiles.md", comment)).toBe("#12, or #12");
  });

  it("loses its heading, and keeps what's around it", () => {
    expect(link('(issues/launch.md#plan), "issues/launch.md"')).toBe(
      '(#3), "#3"',
    );
    expect(link("issues/launch.md's plan\nissues/launch.md")).toBe(
      "#3's plan\n#3",
    );
  });

  it("in text that's in no file, as a status is, is from the root", () => {
    expect(link("On projects/maps/issues/tiles.md, not tiles.md", "")).toBe(
      "On #12, not tiles.md",
    );
  });

  it("after its repository's name is that repository's reference", () => {
    expect(
      link("On acme/tools:issues/release.md, acme/atlas:issues/launch.md"),
    ).toBe("On acme/tools#7, acme/atlas#3");
  });

  it("names its repository in text that's read outside it", () => {
    expect(
      IssueLinks.linkIssues(
        "On issues/launch.md",
        { repo: "acme/atlas", path: "", named: true },
        (repo, file) => NUMBERS[repo + "/" + file],
      ),
    ).toBe("On acme/atlas#3");
  });

  it("in another repository is its owner/name#n", () => {
    expect(link("Needs acme/tools/issues/release.md first")).toBe(
      "Needs acme/tools#7 first",
    );
  });
});

describe("a Markdown link", () => {
  it("keeps its words, with the reference after them", () => {
    expect(link("Do [the *map* tiles](tiles.md#sizes) first.")).toBe(
      "Do the *map* tiles (#12) first.",
    );
    expect(link('[the launch](/issues/launch.md "Launch")')).toBe(
      "the launch (#3)",
    );
  });

  it("is the reference alone when its words are only a path", () => {
    expect(link("[tiles.md](tiles.md) and [`tiles.md`](tiles.md)")).toBe(
      "#12 and #12",
    );
  });

  it("keeps code in its words", () => {
    expect(link("[what `zoom` does](tiles.md)")).toBe("what `zoom` does (#12)");
  });

  it("to anything else stays whole, whatever its words are", () => {
    const text =
      "[tiles.md](https://example.com/tiles.md), [notes](../notes.md), [top](#top)";
    expect(link(text)).toBe(text);
  });
});

describe("what stays as written", () => {
  it.each([
    ["no text", ""],
    ["a path with no number", "projects/maps/issues/gone.md and README.md"],
    [
      "a path that climbs out of the repository",
      "../../../../issues/launch.md",
    ],
    ["inline code", "`parent: /issues/launch.md`"],
    ["a fenced block", "```sh\ncat issues/launch.md\n```"],
    ["a URL", "https://example.com/issues/launch.md"],
    ["git's commit:path", "main:issues/launch.md, fix/it:issues/launch.md"],
    ["a longer name", "issues/launch.mdx, issues/launch.md/one"],
    ["a reference", "#3 and acme/tools#7"],
  ])("%s", (_, text) => {
    expect(link(text)).toBe(text);
  });

  it("is everything but the links, around code", () => {
    expect(link("`tiles.md` is tiles.md\n```\ntiles.md\n```\ntiles.md")).toBe(
      "`tiles.md` is #12\n```\ntiles.md\n```\n#12",
    );
  });

  it("is everything, the second time", () => {
    const once = link("[the plan](tiles.md) and issues/launch.md");
    expect(link(once)).toBe(once);
  });
});
