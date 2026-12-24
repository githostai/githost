// Which rules cover a branch, which patterns can meet, and what several ask together (githost#1047). Pure.
import { describe, expect, it } from "vitest";
import {
  covering,
  covers,
  coversAll,
  overlaps,
  rulesNamed,
} from "../src/repo/patterns.ts";
import { strictest } from "../src/protection/protection-held.ts";
import { MIGRATED } from "../src/protection/protection.ts";

describe("the rules that cover a branch", () => {
  it("are all those whose pattern matches and that don't leave it out, the most specific first", () => {
    const rules = [
      // As one is stored, its settings saying what it leaves out.
      { pattern: "refs/heads/**", rule: { exclude: ["refs/heads/wip"] } },
      { pattern: "refs/heads/release/*", exclude: ["refs/heads/release/old"] },
      { pattern: "refs/heads/release/1", exclude: [] },
      { pattern: "refs/heads/main", exclude: [] },
      { pattern: "refs/heads/release/**", exclude: [] },
    ];
    const names = (ref: string): string[] =>
      covering(ref, rules).map((r) => r.pattern.slice("refs/heads/".length));
    expect(names("refs/heads/release/1")).toEqual([
      "release/1",
      "release/*",
      "release/**",
      "**",
    ]);
    expect(names("refs/heads/release/old")).toEqual(["release/**", "**"]);
    expect(names("refs/heads/topic")).toEqual(["**"]);
    expect(names("refs/heads/wip")).toEqual([]);
    expect(names("refs/tags/v1")).toEqual([]);
  });

  it("leave out what any of their exclusions matches", () => {
    const rule = { pattern: "**", exclude: ["wip/**", "main"] };
    expect(covers("refs/heads/topic", rule)).toBe(true);
    expect(covers("refs/heads/wip/a/b", rule)).toBe(false);
    expect(covers("refs/heads/main", rule)).toBe(false);
  });

  it("are named as a refusal says them", () => {
    const named = (...of: string[]): string =>
      rulesNamed(of.map((p) => ({ pattern: "refs/heads/" + p })));
    expect(named("main")).toBe("rule for main");
    expect(named("main", "*")).toBe("rules for main and *");
    expect(named("a", "a*", "*")).toBe("rules for a, a* and *");
  });
});

describe("two patterns", () => {
  it.each([
    ["main", "main", true],
    ["main", "ma*", true],
    ["main", "dev", false],
    ["release/*", "*/1", true],
    ["release/*", "*", false],
    ["release/*", "**", true],
    ["a*c", "ab*", true],
    ["a*c", "b*c", false],
    ["*-x", "y-*", true],
    ["a/**/z", "a/*", false],
    ["a/**", "a/*", true],
    ["refs/tags/*", "*", false],
    ["refs/**", "main", true],
  ])("%s and %s: could one name match both? %s", (a, b, both) => {
    expect(overlaps(a, b)).toBe(both);
    expect(overlaps(b, a)).toBe(both);
  });

  it("are weighed quickly however many wildcards they hold", () => {
    const many = "*a".repeat(120);
    expect(overlaps(many + "b", many + "c")).toBe(false);
  });

  it("leave nothing of a rule when an exclusion matches all its pattern does", () => {
    expect(coversAll(["*"], "main")).toBe(true);
    expect(coversAll(["release/*"], "release/*")).toBe(true);
    expect(coversAll(["**"], "release/**")).toBe(true);
    // `*` stops at a slash, so it leaves `release/1` covered.
    expect(coversAll(["*"], "**")).toBe(false);
    expect(coversAll(["release/1"], "release/*")).toBe(false);
    expect(coversAll([], "main")).toBe(false);
  });
});

describe("what several rules ask together", () => {
  const none = {
    ...MIGRATED,
    reviews: null,
    checks: null,
    conversationResolution: false,
    enforceAdmins: false,
  };

  it("is the strictest of each part", () => {
    const reviews = {
      count: 1,
      dismissStale: true,
      lastPush: false,
      codeOwners: false,
    };
    const a = {
      ...none,
      reviews,
      checks: { strict: false, contexts: ["build", "lint"], runner: [] },
      linearHistory: true,
    };
    const b = {
      ...none,
      reviews: { ...reviews, count: 2, dismissStale: false, codeOwners: true },
      checks: { strict: true, contexts: ["build", "test"], runner: ["build"] },
      lock: true,
    };
    const both = {
      reviews: {
        count: 2,
        dismissStale: true,
        lastPush: false,
        codeOwners: true,
      },
      checks: {
        strict: true,
        contexts: ["build", "lint", "test"],
        runner: ["build"],
      },
      linearHistory: true,
      lock: true,
      conversationResolution: false,
      mergeQueue: null,
    };
    expect(strictest([a, b])).toEqual(both);
    expect(strictest([])).toBeNull();
    expect(strictest([none, none])).toMatchObject({
      reviews: null,
      checks: null,
      lock: false,
    });
  });
});
