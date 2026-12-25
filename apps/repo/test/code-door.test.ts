// How many pages of changes this object lets in for people who aren't signed in (code/code-door.ts).
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { SAYS_MS } from "@githost/engine/visitors";
import {
  COMES_MS,
  MOST,
  mayEnter,
  throughDoor,
} from "../src/code/code-door.ts";

const inObject = (
  name: string,
  see: (storage: DurableObjectStorage) => Promise<void>,
): Promise<void> =>
  runInDurableObject(env.RepoDomain.getByName(name), (_, state) =>
    see(state.storage),
  );

describe("the pages of changes let in", () => {
  it("are as many as the engine has places for, whether their read has come yet or not", async () => {
    await inObject("door-1", async (storage) => {
      for (let i = 0; i < MOST; i++)
        expect(mayEnter(storage, "r1", 1000)).toBe(true);
      expect(mayEnter(storage, "r1", 1000)).toBe(false);
      const { promise, resolve } = Promise.withResolvers<string>();
      const read = throughDoor(storage, "compare", undefined, () => promise);
      expect(mayEnter(storage, "r1", 1000)).toBe(false);
      resolve("read");
      expect(await read).toBe("read");
      expect(mayEnter(storage, "r1", 1000)).toBe(true);
      expect(mayEnter(storage, "r1", 1000)).toBe(false);
    });
  });

  it("make room when a read fails, and when one never comes", async () => {
    await inObject("door-2", async (storage) => {
      for (let i = 0; i < MOST; i++) mayEnter(storage, "r1", 1000);
      await expect(
        throughDoor(storage, "commit", undefined, () =>
          Promise.reject(new Error("gone")),
        ),
      ).rejects.toThrow("gone");
      expect(mayEnter(storage, "r1", 1000)).toBe(true);
      expect(mayEnter(storage, "r1", 1000)).toBe(false);
      expect(mayEnter(storage, "r1", 1001 + COMES_MS)).toBe(true);
    });
  });

  it("aren't counted by what a file's page reads", async () => {
    await inObject("door-3", async (storage) => {
      for (let i = 0; i < MOST; i++) mayEnter(storage, "r1", 1000);
      await throughDoor(storage, "tree", undefined, () => Promise.resolve());
      await throughDoor(storage, "history", 1, () => Promise.resolve());
      expect(mayEnter(storage, "r1", 1000)).toBe(false);
    });
  });

  it("are said in the log when they're turned away: a line a minute at most, and the last of them by the next page", async () => {
    const said = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await inObject("door-4", async (storage) => {
        const lines = () => said.mock.calls.map((c) => String(c[0]));
        for (let i = 0; i < MOST; i++) mayEnter(storage, "r1", 1000);
        expect(lines()).toEqual([]);
        for (let i = 0; i < 50; i++) mayEnter(storage, "r1", 1000);
        const line = (n: number) =>
          `repo: r1 has more visitors' reads than places: ${String(n)} turned away since the last such line`;
        expect(lines()).toEqual([line(1)]);
        expect(mayEnter(storage, "r1", 1000 + SAYS_MS)).toBe(true);
        expect(lines()).toEqual([line(1), line(49)]);
        mayEnter(storage, "r1", 1000 + 2 * SAYS_MS);
        expect(lines()).toHaveLength(2);
        await Promise.resolve();
      });
    } finally {
      said.mockRestore();
    }
  });
});
