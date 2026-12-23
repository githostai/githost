// An approval of a pull request whose base changed after the approved commit was pushed (pulls-base-read.ts):
// whoever may have read it on the old base hears so before it counts.
import type { CodeActions } from "@githost/engine/contract";
import { describe, expect, it } from "vitest";
import * as PullsBaseRead from "../src/pulls/pulls-base-read.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type * as Pulls from "../src/pulls/pulls.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OWNER,
  PERSON,
  T0,
  acting,
  thrown,
  withCollab,
} from "./fixtures/collab-world.ts";
import { noEngine } from "./fixtures/engine-fake.ts";

const owner = acting(OWNER, "admin");
const agent = acting(AGENT, "write", OWNER);
const person = acting(PERSON, "write");

/** The person's open pull request from `topic` into main. */
const open = (access: Repo.ContextAccess): { readonly number: number } => {
  const repoId = access.context.entity.repoId;
  return PullsOps.openPull(
    access,
    person,
    {
      create: {
        title: "Tides",
        head: { ref: "topic", oid: "b".repeat(40), repoId },
        base: { ref: "main", oid: "a".repeat(40), repoId },
      },
      mentions: [],
    },
    T0,
  );
};

/** Pull `n` given the base `ref` by hand. */
function rebase(
  access: Repo.ContextAccess,
  n: number,
  ref: string,
  now: number,
): void {
  access.context.sql.exec(
    "INSERT OR REPLACE INTO refs (name, oid) VALUES (?, ?)",
    "refs/heads/" + ref,
    "d".repeat(40),
  );
  PullsOps.editPull(
    access,
    person,
    {
      number: n,
      patch: { base: { ref, repoId: access.context.entity.repoId } },
      mentions: [],
    },
    now,
  );
}

/** `by`'s review, an approval if not said, as the route sends it: its state, or the refusal's words. */
const once = (
  access: Repo.ContextAccess,
  by: ReturnType<typeof acting>,
  n: number,
  now: number,
  create?: Pulls.ReviewCreate,
): string => {
  try {
    return PullsBaseRead.telling(access, n, by.actor.accountId, now, () =>
      PullsOps.submitReview(access, by, n, create ?? { event: "APPROVE" }, now),
    ).state;
  } catch (error) {
    return error instanceof Error ? error.message : "";
  }
};

describe("an approval after the base changed", () => {
  it("is refused once to each reviewer, and again when the base changes again", async () => {
    await withCollab((access) => {
      const n = open(access).number;
      const from = PullsSql.selectRow(access.context.sql, n)?.baseRef ?? "";
      rebase(access, n, "next", T0 + 1);
      const told = `#${String(n)} merges into next now, not ${from}, so it may change something else. Read its changes as they are now, then send the same approval again.`;
      expect(once(access, owner, n, T0 + 2)).toBe(told);
      expect(once(access, owner, n, T0 + 3)).toBe("APPROVED");
      expect(once(access, agent, n, T0 + 4)).toBe(told);
      rebase(access, n, "later", T0 + 5);
      expect(once(access, owner, n, T0 + 6)).toContain(
        "into later now, not next",
      );
      expect(once(access, owner, n, T0 + 7)).toBe("APPROVED");
    });
  });

  it("is taken from a page that shows the base it has, and never from one that shows another", async () => {
    await withCollab((access) => {
      const n = open(access).number;
      const from = PullsSql.selectRow(access.context.sql, n)?.baseRef ?? "";
      rebase(access, n, "next", T0 + 1);
      for (const now of [T0 + 2, T0 + 3])
        expect(
          once(access, owner, n, now, { event: "APPROVE", base: from }),
        ).toBe(
          `#${String(n)} merges into next now, not ${from}, so it may change something else. Once you've read what it does there, approve it for next (on its page, reload first).`,
        );
      expect(
        once(access, owner, n, T0 + 4, { event: "APPROVE", base: "next" }),
      ).toBe("APPROVED");
    });
  });

  it("is taken with nothing said when the base hasn't changed since the commit was pushed, or it approves nothing", async () => {
    await withCollab((access) => {
      const n = open(access).number;
      rebase(access, n, "next", T0 + 1);
      expect(
        once(access, owner, n, T0 + 2, { event: "COMMENT", body: "Hm." }),
      ).toBe("COMMENTED");
      const { headOid: old = "" } =
        PullsSql.selectRow(access.context.sql, n) ?? {};
      PullsOps.moveHead(
        access,
        person,
        {
          number: n,
          head: "e".repeat(40),
          base: "a".repeat(40),
          forced: false,
          act: person.act,
          pastPaths: false,
          keepApprovals: false,
        },
        T0 + 3,
      );
      expect(once(access, owner, n, T0 + 4)).toBe("APPROVED");
      // The old commit was read on either base.
      expect(
        once(access, agent, n, T0 + 5, { event: "APPROVE", commitOid: old }),
      ).toContain("Read its changes as they are now");
    });
  });

  it("covers a pending review's approval too", async () => {
    await withCollab((access) => {
      const n = open(access).number;
      once(access, owner, n, T0 + 1, { body: "So far, good." });
      rebase(access, n, "next", T0 + 2);
      const submit = (now: number, base?: string): string =>
        PullsBaseRead.telling(access, n, OWNER, now, () =>
          PullsOps.submitPending(
            access,
            owner,
            n,
            "APPROVE",
            undefined,
            now,
            undefined,
            [],
            base,
          ),
        ).state;
      expect(thrown(() => submit(T0 + 3)).message).toContain(
        "Read its changes as they are now",
      );
      expect(submit(T0 + 4)).toBe("APPROVED");
    });
  });
});

/** Where main was as the pull request was opened, by its log. */
const MAIN_WAS = "c".repeat(40);

/** The branch `ref` moved to `oid` at `at`. */
const moved = (
  access: Repo.ContextAccess,
  ref: string,
  oid: string,
  at: number,
) =>
  access.context.sql.exec(
    "INSERT INTO ref_log (ref, old, new, act, at) VALUES (?, ?, ?, 0, ?)",
    "refs/heads/" + ref,
    "0".repeat(40),
    oid,
    at,
  );

type Compared = CodeActions["compare"]["answer"];

/** `access` whose engine answers a compare with `answer`, or can't be reached; and what it was asked. */
function comparing(
  access: Repo.ContextAccess,
  answer: Pick<Compared, "since" | "totalFiles"> & {
    readonly paths: readonly string[] | null;
  },
) {
  const asked: Engine.Params[] = [];
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(
      _granted: unknown,
      action: string,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      expect(action).toBe("compare");
      asked.push(params);
      const { paths, ...rest } = answer;
      return Promise.resolve({
        ok: true,
        value: { ...rest, files: paths?.map((path) => ({ path })) ?? null },
      } as Engine.Answer<T>);
    },
  };
  const { context } = access;
  return {
    asked,
    access: {
      ...access,
      context: { ...context, ports: { ...context.ports, engine } },
    },
  };
}

describe("what the reader is told of a base that changed", () => {
  it("is what they read and the base it had then, or as it was pushed for whoever never reviewed it, and nothing once they've read it since", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const row = () => {
        const r = PullsSql.selectRow(sql, n);
        if (r === undefined) throw new Error("no pull");
        return r;
      };
      moved(access, "main", MAIN_WAS, T0 - 5);
      once(access, owner, n, T0 + 1);
      expect(PullsBaseRead.baseSince(sql, OWNER, row())).toBeNull();
      moved(access, "main", "f".repeat(40), T0 + 2);
      rebase(access, n, "next", T0 + 3);
      rebase(access, n, "later", T0 + 4);
      const was = {
        ref: "main",
        oid: MAIN_WAS,
        by: PERSON,
        at: T0 + 4,
        read: row().headOid,
      };
      expect(PullsBaseRead.baseSince(sql, OWNER, row())).toEqual({
        ...was,
        reviewId: expect.any(Number) as number,
      });
      expect(PullsBaseRead.baseSince(sql, AGENT, row())).toEqual({
        ...was,
        reviewId: null,
      });
      once(access, owner, n, T0 + 5, { event: "APPROVE", base: "later" });
      expect(PullsBaseRead.baseSince(sql, OWNER, row())).toBeNull();
      // Back where it was read: nothing's different.
      rebase(access, n, "main", T0 + 6);
      expect(PullsBaseRead.baseSince(sql, AGENT, row())).toBeNull();
    });
  });

  it("is in the refusal: which files, that none differ, or that it can't be told, and the words without it when nobody answers", async () => {
    await withCollab(async (plain) => {
      const n = open(plain).number;
      moved(plain, "main", MAIN_WAS, T0 - 5);
      rebase(plain, n, "next", T0 + 1);
      const refusal = async (access: Repo.ContextAccess): Promise<string> => {
        try {
          await PullsBaseRead.explained(access, n, OWNER, () =>
            PullsBaseRead.telling(access, n, OWNER, T0 + 2, () => {
              const row = PullsSql.selectRow(access.context.sql, n);
              if (row === undefined) throw new Error("no pull");
              PullsBaseRead.mustBeRead(access.context.sql, AGENT, row, {
                event: "APPROVE",
                commitOid: row.headOid,
                base: undefined,
              });
            }),
          );
          return "taken";
        } catch (error) {
          return error instanceof Error ? error.message : "";
        }
      };
      const carried = {
        rewritten: false,
        moved: true,
        carried: true,
        fromStart: false,
        why: null,
      };
      const lead = `#${String(n)} merges into next now, not main`;
      const again =
        "Read its changes as they are now, then send the same approval again.";
      const some = comparing(plain, {
        since: carried,
        totalFiles: 7,
        paths: ["a", "b", "c", "d", "e", "f", "g"],
      });
      expect(await refusal(some.access)).toBe(
        `${lead}. Its commits are the same, but merging it now does something else in 7 files: a, b, c, d, e, and 2 more. ${again}`,
      );
      const head = "b".repeat(40);
      expect(some.asked).toEqual([
        {
          base: head,
          head,
          onto: "d".repeat(40),
          wasOnto: MAIN_WAS,
          perPage: 1,
        },
      ]);
      expect(
        await refusal(
          comparing(plain, { since: carried, totalFiles: 0, paths: [] }).access,
        ),
      ).toBe(
        `${lead}. Its commits are the same, and merging it changes exactly what it did before. ${again}`,
      );
      expect(
        await refusal(
          comparing(plain, {
            since: { ...carried, fromStart: true },
            totalFiles: 1,
            paths: ["low.txt"],
          }).access,
        ),
      ).toContain(
        "in 1 file: low.txt. It conflicts with next, so some of that may be there already.",
      );
      // No files, and never "nothing differs".
      expect(
        await refusal(
          comparing(plain, {
            since: { ...carried, carried: false, why: "conflict" },
            totalFiles: 0,
            paths: null,
          }).access,
        ),
      ).toBe(
        `${lead}. githost can't tell what merging it does differently now, because it conflicts with next: read the whole change. ${again}`,
      );
      expect(await refusal(plain)).toBe(
        `${lead}, so it may change something else. ${again}`,
      );
    });
  });
});
