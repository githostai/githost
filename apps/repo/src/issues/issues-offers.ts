// What a closed issue offers to try (githost/githost#716): the repository reads its last comments, and the description
// of the pull request whose merge closed it, and
// sends what they offer with the issue's review entry to its owner's Tenant (tenant/outcomes), which knows
// who may write here. A field of an event every Tenant takes, and no event of its own: one still on the
// older code reads the entry and leaves the field, where a kind it doesn't know would hold the stream.
import { isAgentId } from "@githost/directory/read";
import { offerOf } from "@githost/lib/offer";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Events from "../events/events.ts";
import type * as Outcomes from "../tenant/outcomes/outcomes.ts";
import * as IssuesSql from "./issues-sql.ts";

/** The comments looked at, the issue's last ones as it closed. */
const LAST = 5;
/** An issue's newest events looked at for its last reopening. */
const LOOKED = 200;
/** One written this long after the close is still about it: some close first and say it after. */
const AFTER_MS = 10 * 60_000;
/** How long the Tenant keeps an offer (OutcomesOps.KEEP_MS): past it, nothing here is news. */
const KEPT_MS = 9 * 86_400_000;

/** The events that change what an issue offers, and those that may only have taken it away. */
const CHANGES: ReadonlyMap<Events.Def["type"], "adds" | "rewrites"> = new Map<
  Events.Def["type"],
  "adds" | "rewrites"
>([
  ["issues.closed", "adds"],
  ["issues.comment_created", "adds"],
  ["issues.comment_edited", "rewrites"],
  ["issues.comment_deleted", "rewrites"],
  ["issues.comment_restored", "rewrites"],
]);

/**
 * What `issue` offers after `event`, as it stands now, newest first and one an author: undefined where
 * there's nothing to send. That's an event that offers nothing, an issue that isn't closed as done or
 * closed over 9 days ago, and a close or a new comment with no offer; an edit, a delete or a restore
 * says so too, since it may have taken one back. Nothing from before the issue was last reopened.
 */
function offersOf(
  sql: SqlStorage,
  origin: string,
  issue: IssuesSql.IssueRow,
  event: Pick<Events.Def, "type" | "payload">,
  now: number,
): readonly Outcomes.Offered[] | undefined {
  const change = CHANGES.get(event.type);
  const { closedAt } = issue;
  if (
    change === undefined ||
    issue.isPull !== 0 ||
    issue.state !== "closed" ||
    issue.stateReason !== "completed" ||
    closedAt === null ||
    closedAt < now - KEPT_MS
  )
    return undefined;
  const found: { readonly offer: Outcomes.Offered; readonly at: number }[] = [];
  for (const c of IssuesSql.selectLatestTexts(
    sql,
    issue.number,
    closedAt + AFTER_MS,
    LAST,
  )) {
    if (
      !isAgentId(c.authorId) ||
      found.some((f) => f.offer.authorId === c.authorId)
    )
      continue;
    const offer = offerOf(c.body, origin);
    if (offer === null) continue;
    const { more, ...shown } = offer;
    found.push({
      offer: {
        authorId: c.authorId,
        ...shown,
        comment: more ? c.id : null,
        pull: null,
      },
      at: c.at,
    });
  }
  // An agent whose merged pull request closes the issue seldom writes there again: its description says what it made
  // (githost/githost#1016). What was said on the issue comes first.
  // The close names that pull request itself, so closing many by hand reads nothing here.
  const by =
    found.length >= LAST
      ? null
      : event.type === "issues.closed"
        ? event.payload["pull"]
        : IssuesSql.selectClosedWith(sql, issue.number, closedAt).pull;
  const pull =
    typeof by === "number" ? IssuesSql.selectMerged(sql, by) : undefined;
  if (
    pull !== undefined &&
    isAgentId(pull.authorId) &&
    !found.some((f) => f.offer.authorId === pull.authorId)
  ) {
    const offer = offerOf(pull.body, origin);
    if (offer !== null) {
      const { more, ...shown } = offer;
      found.push({
        offer: {
          authorId: pull.authorId,
          ...shown,
          comment: null,
          pull: more ? pull.number : null,
        },
        at: pull.at,
      });
    }
  }
  // Reopened, what it offered before wasn't right: closed again, only what was written or merged since is offered,
  // and never the old sentence with a new time (githost/githost#157). Read only where there's something to offer.
  const reopened =
    found.length === 0
      ? undefined
      : IssuesSql.selectReopenedAt(sql, issue.number, closedAt, LOOKED);
  const offers = found
    .filter((f) => reopened === undefined || f.at >= reopened)
    .map((f) => f.offer);
  return offers.length === 0 && change === "adds" ? undefined : offers;
}

export { offersOf };
