// A retired agent's downloads as its page's rows say them (lib/account/left.ts, githost#780).
import { describe, expect, it } from "vitest";
import {
  leftSays,
  leftSize,
  leftTitle,
  leftWhy,
  type LeftRow,
} from "../src/lib/account/left";

const row = (over: Partial<LeftRow> = {}): LeftRow => ({
  folder: "site",
  repository: "mona/site",
  hidden: false,
  why: "the push was refused.",
  bytes: 3_565_158,
  files: 1200,
  goesAt: 0,
  may: true,
  who: null,
  ...over,
});

describe("a retired agent's download", () => {
  it("says what it is, its size, and why it wasn't pushed", () => {
    expect([leftTitle(row()), leftSize(row()), leftWhy(row())]).toEqual([
      "mona/site",
      "1,200 files, 3.4 MB",
      "It wasn't pushed: the push was refused.",
    ]);
    expect(leftSays(row())).toBeNull();
    const files = row({ folder: "/files", repository: null, files: 1 });
    expect([leftTitle(files), leftWhy(files)]).toEqual([
      "Files in no repository",
      null,
    ]);
    expect(leftSize(files)).toBe("1 file, 3.4 MB");
    expect(leftTitle(row({ folder: "old", repository: null }))).toBe("old");
    expect(leftTitle(row({ folder: ".", repository: null }))).toBe(
      "Everything in its folder",
    );
  });

  it("says who can have it, and names nothing its reader can't see", () => {
    expect(leftSays(row({ may: false, who: "mona" }))).toBe(
      "mona can download it.",
    );
    expect(leftSays(row({ may: false }))).toBeNull();
    const hidden = row({
      folder: "",
      repository: null,
      hidden: true,
      why: null,
      may: false,
    });
    expect([leftTitle(hidden), leftWhy(hidden)]).toEqual([
      "A repository you can't see",
      null,
    ]);
  });

  it("says one with no download is kept until it's deleted", () => {
    const none = row({ bytes: null, files: null, goesAt: null });
    expect(leftSize(none)).toBeNull();
    expect(leftSays(none)).toBe(
      "githost couldn't make a download of it. It's kept until you delete it.",
    );
  });
});
