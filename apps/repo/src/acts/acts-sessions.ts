// Which session an act was done in, for a reader who may open that session (githost#127). Whoever can't
// is told nothing, not even that there is one. Every read that shows a session of someone's words asks here,
// so the rule is in one place and a front only draws what it's given.
//
// The rule is auth's for a session's page (session-ops.ts isReader), answered without asking auth about
// each agent: an act keeps whom its agent answered to, and the directory which organizations the reader
// owns. So it isn't the same as auth's own `sees` (packages/rest reach.ts), which asks about one agent as things stand
// now. This is as they stood when the agent acted, and differs in two cases:
// - whoever was handed the agent since isn't told of a session from before, though they could open it;
// - a maker who has left its organization since is still told of one, and auth answers 404 when they open it
//   (org-agents.test.ts holds that). The directory doesn't say who a member is, only who an owner is.
import { failureLine } from "@githost/lib/failure-line";
import { ownedAmong } from "@githost/directory/org-owners";
import type { Principal } from "@githost/lib/claims";
import { fullCredential } from "../repo/acting.ts";
import { decidingClaims } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as ActsSql from "./acts-sql.ts";
import type * as Acts from "./acts.ts";

/** The sessions the reader may open, by the act done in each. */
type OpenSessions = ReadonlyMap<Acts.Id, string>;

const NONE: OpenSessions = new Map();

/** Who may be shown any session at all: a person or an agent, on a credential that isn't fine-grained. */
function readerOf(access: Repo.ContextAccess): Principal | undefined {
  const c = decidingClaims(access.claims);
  return (c?.kind === "user" || c?.kind === "agent") && fullCredential(access)
    ? c
    : undefined;
}

/** Whether the caller could be shown a session at all: asked first, so a page for nobody reads no act. */
const mayOpenAny = (access: Repo.ContextAccess): boolean =>
  readerOf(access) !== undefined;

/**
 * Which of the organizations `ids` `reader` owns. None when the directory can't say: a page is worth more than
 * its links, and the reader's own agents' are still shown.
 */
async function ownedBy(
  access: Repo.ContextAccess,
  reader: Principal,
  ids: readonly number[],
): Promise<ReadonlySet<number>> {
  if (reader.kind !== "user") return new Set();
  try {
    return await ownedAmong(access.context.directory, reader.id, ids);
  } catch (e) {
    console.error(failureLine("sessions: whose organizations", e));
    return new Set();
  }
}

/**
 * Of the acts `ids`, those done in a session the caller may open: a seek an act, and one directory read at
 * most, however many there are, asked only where an organization's agent did one and its chain doesn't
 * already name the reader. None for nobody signed in, and none for a fine-grained token, which reads no
 * transcript whoever's it is.
 */
async function openTo(
  access: Repo.ContextAccess,
  ids: Iterable<Acts.Id>,
): Promise<OpenSessions> {
  const reader = readerOf(access);
  if (reader === undefined) return NONE;
  const acts = [
    ...ActsSql.selectMany(access.context.sql, [...ids]).values(),
  ].filter((a) => a.session !== null);
  const answersTo = (a: Acts.Val): boolean =>
    a.accountId === reader.id ||
    a.ownerId === reader.id ||
    a.chain.includes(reader.id);
  const owned = await ownedBy(
    access,
    reader,
    acts.flatMap((a) =>
      answersTo(a) || a.ownerId === null ? [] : [a.ownerId],
    ),
  );
  return new Map(
    acts.flatMap((a): [Acts.Id, string][] =>
      a.session !== null &&
      (answersTo(a) || (a.ownerId !== null && owned.has(a.ownerId)))
        ? [[a.id, a.session]]
        : [],
    ),
  );
}

/** The acts `shown` keep, for openTo. */
const actsIn = (
  shown: readonly { readonly act?: Acts.Id }[],
): readonly Acts.Id[] =>
  shown.flatMap((x) => (x.act === undefined ? [] : [x.act]));

/** `of` with the session it was written in, where `open` has it. */
function withSession<T extends object>(
  of: T,
  open: OpenSessions,
  act: Acts.Id | undefined,
): T & { readonly session?: string } {
  const session = act === undefined ? undefined : open.get(act);
  return session === undefined ? of : { ...of, session };
}

export type { OpenSessions as Open };
export { actsIn, mayOpenAny, openTo, withSession };
