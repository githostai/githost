// Update now on a computer's page (githost#1177): its person asks, and this says so down the computer's socket. It says
// nothing else. Which version, where from and whether it's newer are the computer's own to decide
// (crates/githostd/src/update.rs), so nothing that can speak here chooses what runs there. auth has checked who asks.
import { HttpError } from "@githost/lib/http-error";
import { UPDATE_AGAIN_MS } from "@githost/lib/runner-versions";
import type * as Ctx from "../runner-queue-context.ts";
import * as LinkOps from "../link/link-ops.ts";
import * as RunnerQueue from "../runner-queue.ts";
import * as RunnerSql from "../runner-queue-sql.ts";

const refused = (type: string, message: string): HttpError =>
  new HttpError({ status: 409, type, message });

/** Ask the computer to update itself. 409 where it can't, isn't connected, or is at it already. */
function ask(context: Ctx.Context, now: number): void {
  const { entity } = context;
  if (entity.kind !== "local" || !entity.canUpdate)
    throw refused(
      "cant-update",
      "This computer's githost-runner can't update itself: run the command there",
    );
  if (RunnerQueue.isUpdating(entity.updateAskedAt, now))
    throw refused("updating", "It's updating already");
  const last = entity.updates[0];
  if (last?.failed !== undefined && now - last.at < UPDATE_AGAIN_MS)
    throw refused(
      "failed-lately",
      "The last update failed a moment ago: try again in a few minutes",
    );
  if (!LinkOps.knock(context, { kind: "update" }, now))
    throw refused("offline", "This computer isn't connected to githost now");
  const asked = RunnerSql.setUpdateAsked(context.sql, now);
  if (asked !== undefined) context.entity = asked;
}

export { ask };
