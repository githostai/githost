// Everything the reader asked agents for themselves, however long ago, and what came of each (githost#1169): what isn't
// done, those asked last first, then what is, by when. Home has the last week or so of it, and this the rest. Asked of
// whoever's agents they may ask: their own, then their organizations'.
//
// Bounds, in subrequests: 8. Whose agents (1, the reader's own Tenant), both lists at each of the first HOME_OWNERS owners
// (6), as Home asks, and the names (1). A later page reads one of the lists.
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import { namedByIds } from "@githost/directory/read";
import * as Tenant from "@githost/repo/tenant";
import {
  asOne,
  askedRow,
  type DoneRow,
  type GoesOn,
  type OwnerPage,
  restText,
  startRow,
  type StillOn,
} from "../asked-list";
import { HOME_OWNERS } from "../home/agents";
import type { Asked } from "../home/yours";
import type { Services } from "../services/request";
import { askInMessage } from "./ask-words";
import { listsOf } from "./find-agents";
import { onTenant } from "./on-tenant";
import { spokeOfListed } from "./spoke";
import { heldAsk } from "./spoke-words";

/** The most of either list one page has, and the most an owner answers. */
const MOST = 50;

export type AskedList = Tenant.AskedFor.OwnQuery["list"];

/** A later page: of which list, and where each owner's goes on. */
export interface LaterPage {
  readonly list: AskedList;
  readonly rest: readonly GoesOn[];
}

export interface AskedByMe {
  readonly open: readonly Asked[];
  readonly done: readonly DoneRow[];
  /** Where each list goes on, for the address of its next page; null where it ends. */
  readonly openRest: string | null;
  readonly doneRest: string | null;
  /** Owners that couldn't be read just now, by login: what was asked of their agents isn't here. */
  readonly unread: readonly string[];
  /** Organizations past the most one page asks, by login. */
  readonly unasked: readonly string[];
}

interface OwnerRead extends GoesOn {
  /** null: it couldn't be read. */
  readonly page: Tenant.AskedFor.OwnPage | null;
}

const NOTHING: Tenant.AskedFor.OwnPage = {
  jobs: [],
  agents: [],
  starts: [],
  next: null,
};

async function pageOf(
  s: Services,
  list: AskedList,
  { ownerId, from }: GoesOn,
): Promise<OwnerRead> {
  try {
    const page = await onTenant(s, "tenant asked by me", (on) =>
      Tenant.askedByMe(on, { tenantId: ownerId }, list, MOST, from),
    );
    // It won't tell this reader: they've asked nothing of its agents that's theirs to see.
    return { ownerId, from, page: page ?? NOTHING };
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return { ownerId, from, page: NOTHING };
    console.error(failureLine(`asked by me: owner ${String(ownerId)}`, e));
    return { ownerId, from, page: null };
  }
}

const read = (o: OwnerRead): o is OwnerPage & OwnerRead => o.page !== null;

export async function askedByMe(
  s: Services,
  me: string,
  origin: string,
  later: LaterPage | undefined,
): Promise<AskedByMe> {
  const viewer = s.viewerId;
  const owners = viewer === null ? [] : [...(await listsOf(s, me)).keys()];
  const asked = owners.slice(0, HOME_OWNERS);
  const reads = (list: AskedList): Promise<readonly OwnerRead[]> =>
    Promise.all(
      (later === undefined
        ? asked.map((ownerId): GoesOn => ({ ownerId, from: undefined }))
        : later.list === list
          ? // An address names owners of its own: only the reader's are asked.
            later.rest.filter((r) => asked.includes(r.ownerId))
          : []
      ).map((at) => pageOf(s, list, at)),
    );
  const [open, done] = await Promise.all([reads("open"), reads("done")]);
  const opened = asOne("open", open.filter(read), MOST);
  const finished = asOne("done", done.filter(read), MOST);
  const failed = [...open, ...done].flatMap((o) =>
    o.page === null ? [o.ownerId] : [],
  );
  const unasked = later === undefined ? owners.slice(HOME_OWNERS) : [];
  const starts = open.flatMap((o) =>
    (o.page?.starts ?? []).map((row) => ({ ownerId: o.ownerId, row })),
  );
  const ids = [
    ...new Set([
      ...starts.flatMap((x) => [x.row.accountId, x.ownerId]),
      ...[...opened.jobs, ...finished.jobs].map((j) => j.accountId),
      ...failed,
      ...unasked,
    ]),
  ];
  if (ids.length > 0) s.budget.spend("directory names by id");
  const named =
    ids.length === 0 ? undefined : await namedByIds(await s.directory(), ids);
  const now = Date.now();
  const on = new Map(
    open.flatMap((o) =>
      (o.page?.agents ?? []).map((a): [number, StillOn] => [
        a.accountId,
        {
          stands: Tenant.Standing.ofRow(a, now),
          unread:
            a.held?.unreadIn !== undefined && a.held.unreadIn === a.run.session,
          saysDone: a.held?.state === "says_done",
          said: a.status,
          question:
            a.withMe?.asked == null ? null : askInMessage(a.withMe.asked.text),
        },
      ]),
    ),
  );
  const rowOf = (job: Tenant.AskedFor.Own): Asked | undefined =>
    askedRow(
      job,
      named?.agents.get(job.accountId)?.login,
      on.get(job.accountId),
      viewer ?? 0,
      origin,
    );
  const loginsOf = (of: readonly number[]): readonly string[] =>
    [...new Set(of)].flatMap((id) => named?.accounts.get(id)?.login ?? []);
  const restOf = (rest: readonly GoesOn[]): string | null =>
    rest.length === 0 ? null : restText(rest);
  const waiting = starts.flatMap(({ row }) => {
    const agent = named?.agents.get(row.accountId);
    const { asks } = row;
    if (agent === undefined || asks?.words === undefined) return [];
    const spoke = spokeOfListed(
      { login: agent.owner, type: agent.ownerType },
      row,
      (id) => named?.accounts.get(id)?.login ?? "somebody",
    );
    return [
      startRow({
        login: agent.login,
        words: asks.words,
        at: asks.at,
        line: heldAsk(spoke, viewer)?.line ?? "",
      }),
    ];
  });
  return {
    // Those asked last first, a start that waits among them.
    open: [...waiting, ...opened.jobs.flatMap((j) => rowOf(j) ?? [])].toSorted(
      (a, b) => (b.askedAt ?? 0) - (a.askedAt ?? 0),
    ),
    done: finished.jobs.flatMap((j): DoneRow[] => {
      const row = rowOf(j);
      return row === undefined ? [] : [{ row, at: j.place.at }];
    }),
    openRest: restOf(opened.rest),
    doneRest: restOf(finished.rest),
    unread: loginsOf(failed),
    unasked: loginsOf(unasked),
  };
}
