// Questions from before they stood until answered (githost/githost#886): those that had stopped counting stay over.
import type { DurableObjectState } from "@cloudflare/workers-types";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { expect, it } from "vitest";
import timeline0012 from "../migrations/timeline/0012-questions.sql";
import timeline0013 from "../migrations/timeline/0013-covers.sql";
import waiting0006 from "../migrations/waiting/0006-questions-stand.sql";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import * as TimelineSql from "../src/tenant/timeline/timeline-sql.ts";
import * as WaitingSql from "../src/tenant/waiting/waiting-sql.ts";

const AGENT = 900;
const DAY = 86_400_000;

it("leaves a question over that was a day old when questions began to stand, and keeps a newer one", async () => {
  await runInDurableObject(
    env.TenantDomain.getByName("questions-stand"),
    (_instance: TenantDomain, state: DurableObjectState) => {
      const { sql } = state.storage;
      const now = Date.now();
      // The tables as they were before the two.
      applyAspectMigrations(state.storage, [
        ...TimelineSql.migrations,
        ...WaitingSql.migrations.filter((m) => m.version < 6),
      ]);
      for (const [id, other, at] of [
        ["old", 1, now - 2 * DAY],
        ["new", 2, now - DAY / 2],
      ] as const) {
        sql.exec(
          "INSERT INTO timeline_message (message_id, account_id, direction, other_id, at, from_id, from_kind, to_id, to_kind, text, asks) " +
            "VALUES (?, ?, 'sent', ?, ?, ?, 'agent', ?, 'user', 'Feet or meters?', 1)",
          id,
          AGENT,
          other,
          at,
          AGENT,
          other,
        );
        sql.exec(
          "INSERT INTO mention_asked (asker_id, repo_id, number, account_id, at, asks) VALUES (?, 1, ?, 1, ?, 1)",
          AGENT,
          other,
          at,
        );
      }
      sql.exec(timeline0012);
      sql.exec(timeline0013);
      sql.exec(waiting0006);
      expect(
        WaitingSql.selectQuestions(sql, AGENT, 8).map((q) => q.otherId),
      ).toEqual([2]);
      expect(
        WaitingSql.selectAsked(sql, AGENT, now - 3 * DAY, 8).map((a) => [
          a.number,
          a.asks,
        ]),
      ).toEqual([
        [2, 1],
        [1, 0],
      ]);
      const answered = (id: string, covers: number | null) =>
        sql.exec(
          "INSERT INTO timeline_message (message_id, account_id, direction, other_id, at, from_id, from_kind, to_id, to_kind, text, covers) " +
            "VALUES (?, ?, 'received', 2, ?, 2, 'user', ?, 'agent', 'Meters.', ?)",
          id,
          AGENT,
          now,
          AGENT,
          covers,
        );
      // One that says it answers nothing leaves the question; one from before messages said which answers all before it.
      answered("nothing", 0);
      expect(WaitingSql.selectQuestions(sql, AGENT, 8)).toHaveLength(1);
      answered("older", null);
      expect(WaitingSql.selectQuestions(sql, AGENT, 8)).toEqual([]);
    },
  );
});
