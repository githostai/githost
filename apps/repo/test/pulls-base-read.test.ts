// An approval of a pull request whose base changed after the approved commit was pushed (pulls-base-read.ts):
// whoever may have read it on the old base hears so before it counts.
import { describe, expect, it } from "vitest";
import * as PullsBaseRead from "../src/pulls/pulls-base-read.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type * as Pulls from "../src/pulls/pulls.ts";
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
      const told = `#${String(n)} merges into next now, not ${from}, so it may change something else. Read its changes as they are now, then send the same approval again`;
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
          `this pull request merges into next now, not ${from}, so it may change something else: reload it and read it again before you approve`,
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
