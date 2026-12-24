// Which repository a status's `#3` is in when the agent has no goal to say (githost#1029): the one
// repository its words name that the agent reads.
import { describe, expect, it } from "vitest";
import type * as Reads from "../src/reads/reads.ts";
import { about, type GoalRepo } from "../src/said/said-about.ts";

const ORIGIN = "https://githost.example";

type Entry = Reads.ReadableAnswer["found"][number]["repo"];

const entry = (repoId: number, name: string): Entry => ({
  repoId,
  name,
  ownerId: 1,
  ownerLogin: "maya",
  visibility: "private",
  createdAt: 0,
  description: null,
  topics: [],
  defaultBranch: null,
  parentId: null,
  updatedAt: 0,
  pushedAt: null,
  lastPush: null,
  refs: 0,
  openPulls: 0,
  archived: false,
  hasWiki: false,
  hasIssues: true,
  isTemplate: false,
  role: null,
});

const PARCEL = entry(7, "parcel");
const NOTES = entry(8, "field-notes");

/** What the agent reads, by the name asked: parcel by its old name too. */
const READS = new Map([
  ["maya/parcel", PARCEL],
  ["maya/post", PARCEL],
  ["maya/field-notes", NOTES],
]);

const aboutOf = (
  text: string,
  {
    goal = { kind: "none" },
    unread = [],
  }: { goal?: GoalRepo; unread?: readonly string[] } = {},
) => {
  const asked: string[][] = [];
  return about(
    text,
    ORIGIN,
    () => Promise.resolve(goal),
    (names) => {
      const all = names.map((n) => (n.owner + "/" + n.name).toLowerCase());
      asked.push(all);
      return Promise.resolve({
        asOf: 0,
        unread: { names: unread, ids: [] },
        found: all.flatMap((n) => {
          const repo = READS.get(n);
          return repo === undefined ? [] : [{ asked: n, repo }];
        }),
      });
    },
  ).then((said) => ({ said, asked }));
};

const NONE = { issue: null, inferred: false, copies: [] };

describe("a #3 alone, from an agent with no goal", () => {
  it("is in the one repository the words name", async () => {
    const { said, asked } = await aboutOf(
      "Wrote guide.md and opened PR #3 on maya/parcel (branch guide), asking @maya to review.",
    );
    expect(said).toEqual({
      issue: { repo: "maya/parcel", repoId: 7, number: 3 },
      inferred: true,
      copies: [],
    });
    expect(asked).toEqual([["maya/parcel"]]);
  });

  it("is in it by its address, and past names that aren't repositories the agent reads", async () => {
    const issue = { repo: "maya/parcel", repoId: 7, number: 3 };
    for (const text of [
      `Opened #3 at ${ORIGIN}/maya/parcel for the React/Astro move.`,
      "Opened #3 on maya/parcel, from branch maya/scribe.",
      "Opened #3 on maya/parcel, which was maya/post.",
    ])
      expect((await aboutOf(text)).said, text).toEqual({
        issue,
        inferred: true,
        copies: [],
      });
  });

  it("gives way to an issue named with its repository, wherever that comes", async () => {
    const { said } = await aboutOf(
      'So that "opened #3 on maya/field-notes" is found (maya/parcel#12).',
    );
    expect(said).toEqual({
      issue: { repo: "maya/parcel", repoId: 7, number: 12 },
      inferred: false,
      copies: [{ repoId: 8, repo: "maya/field-notes", issue: null }],
    });
  });

  it("is only words where they name none, several, or one that didn't answer", async () => {
    const none = await aboutOf("Opened #3.");
    expect(none).toEqual({ said: NONE, asked: [] });
    const several = "Opened #3 on maya/parcel, after maya/field-notes.";
    expect((await aboutOf(several)).said).toEqual(NONE);
    const unread = ["ravi/kiln"];
    const quiet = await aboutOf("#3 on maya/parcel, as ravi/kiln has it.", {
      unread,
    });
    expect(quiet.said).toEqual(NONE);
  });
});

it("is in the goal's repository where there's a goal, and the one named gets a copy", async () => {
  const { said } = await aboutOf("Opened #3, as maya/parcel does it.", {
    goal: { kind: "repo", repo: "maya/field-notes" },
  });
  expect(said).toEqual({
    issue: { repo: "maya/field-notes", repoId: 8, number: 3 },
    inferred: false,
    copies: [{ repoId: 7, repo: "maya/parcel", issue: null }],
  });
});

it("is only words while the goal's repository isn't known, whatever else is named: it may be a private one's", async () => {
  for (const text of [
    "On #12, the way maya/parcel does it.",
    "On #12, like maya/parcel#5.",
  ])
    expect(await aboutOf(text, { goal: { kind: "unknown" } }), text).toEqual({
      said: NONE,
      asked: [],
    });
});
