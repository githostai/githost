// A point-in-time recovery as a test can make one: workerd keeps no history to go back to, so the tables a
// recovery would bring back are kept at a moment and put back, and POST /pitr/ended runs on that.
import { runInDurableObject } from "cloudflare:test";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as PitrOps from "../../src/repo/pitr-ops.ts";
import type * as Pitr from "../../src/repo/pitr.ts";
import type { RepoDomain } from "../../src/repo/repo-domain.ts";
import { TEST_KEYS } from "../keys.ts";
import { testSeal } from "../seal.ts";

type Stub = DurableObjectStub<RepoDomain>;
type Row = Record<string, ArrayBuffer | string | number | null>;
/** Tables and the rows they had. */
type Moment = Readonly<Record<string, readonly Row[]>>;

const momentOf = (stub: Stub, tables: readonly string[]): Promise<Moment> =>
  runInDurableObject(stub, (_o: RepoDomain, state: DurableObjectState) =>
    Object.fromEntries(
      tables.map((t) => [
        t,
        state.storage.sql.exec<Row>(`SELECT * FROM "${t}"`).toArray(),
      ]),
    ),
  );

/** The tables of `moment` as they were then; `was`, what POST /pitr says just before. */
const goBack = (stub: Stub, moment: Moment): Promise<Pitr.Was | null> =>
  runInDurableObject(stub, (o: RepoDomain, state: DurableObjectState) => {
    const { sql } = state.storage;
    const was = PitrOps.standing(sql);
    for (const [table, rows] of Object.entries(moment)) {
      sql.exec(`DELETE FROM "${table}"`);
      for (const row of rows) {
        const names = Object.keys(row);
        sql.exec(
          `INSERT INTO "${table}" (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
          ...Object.values(row),
        );
      }
    }
    o.context = undefined;
    return was;
  });

/** `POST /pitr/ended`, as api says it on a recovered repository, for the administrator `by`. */
async function endPitr(
  stub: Stub,
  body: unknown,
  by = 1,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const seal = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "admin", for: by },
  });
  const response = await stub.fetch("https://repo/pitr/ended", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + seal,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

export type { Moment };
export { endPitr, goBack, momentOf };
