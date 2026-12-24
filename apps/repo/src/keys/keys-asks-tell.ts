// An agent's ask for a key, told (the wiki's Secrets-variables-and-the-instance): to the people who may give it here,
// as an ask in their Notifications, and, once it's over, to those same people, whose line leaves what's waiting for them,
// and to an agent that was refused. An agent that ended before anybody answered hears nothing.
//
// Who hears an ask: the people who answer for the agent, then a person who saved a key of that name here, as the
// directory says now (never the seal's chain, which keeps whoever stood there when it was minted), each only if they
// may give it here now (the front's `mayGive`), at most Keys.MAX_TOLD. Nobody else, and the answer names only those
// told, never who was checked: asking needs only a role inside, and mustn't tell an agent who holds secrets here.
//
// What a line says is built from the key's name (KeyNames: [A-Z_][A-Z0-9_]*), the agent's login and the ask's
// id; never from the agent's words, which its page shows as plain text. No line carries a value: an ask has none.
//
// How an ask ended is told from the keys object itself, by its alarm, since an ask can end by any giving of the key, and
// from there it's tried again until it's heard: each ask by itself, and each of those told by itself, so one that
// can't hear keeps nobody else from it. A yes the agent hears once it has the key, from its own account, which
// knows whether its machine is running (keys-homes.ts, then auth's POST /session/key-given).
//
// The agent's home hears that it waits for them, and when it no longer does, so its page can say so.
//
// Subrequests: an ask, `mayGive` for at most MAX_TOLD people, a delivery to each told (1 each) and its home (1). An
// alarm's: one ask's end, a delivery to each told, at most MAX_LINES (1 each), its home (1), and for a no the decliner's login (1) and a message to the agent (1).
import { failureLine } from "@githost/lib/failure-line";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import * as DirectoryRead from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Inbound from "@githost/lib/inbound";
import type { Env } from "../cloudflare.ts";
import * as InboxClient from "../inbox/inbox-client.ts";
import type * as Inbox from "../inbox/inbox.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import * as Waiting from "../tenant/waiting/waiting.ts";
import * as KeysAlarm from "./keys-alarm.ts";
import * as Keys from "./keys.ts";
import * as KeysSql from "./keys-sql.ts";

const RETRY_BASE_MS = 2_000;

/** Where an ask stands, for its lines: a repository's, or a person's or an organization's own (`repo` null). */
interface AskAt {
  readonly repo: Inbox.RepoRef | null;
  /** Whose keys, as an object is named: `r12`, `a5`. */
  readonly scope: string;
  /** The page of its keys, from the site's root. */
  readonly page: string;
  /** What the agent would like, for the line: "NPM_TOKEN in acme/site". */
  readonly what: string;
}

/** The ask's subject's id is the ask's own in its repository's, and whole where there's no repository to tell it by. */
const lineOf = (env: Env, at: AskAt, ask: Keys.Ask): Keys.AskLine => ({
  repo: at.repo,
  id: at.repo === null ? at.scope + "." + String(ask.id) : String(ask.id),
  url: env.PUBLIC_ORIGIN + at.page + "/asks/" + String(ask.id),
});

/**
 * One delivery, on a seal for that recipient alone. An Inbox that isn't there (404, 410: an account gone) is let
 * go, and false; any other failure throws.
 */
async function deliver(
  env: Env,
  to: number,
  delivery: Inbox.Delivery,
): Promise<boolean> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "deliver", for: to },
    rid: crypto.randomUUID(),
  });
  try {
    await InboxClient.deliver(
      { InboxDomain: env.InboxDomain, token },
      { accountId: to },
      delivery,
    );
    return true;
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 404 || error.status === 410)
    )
      return false;
    throw error;
  }
}

/** What each of an ask's deliveries has. */
const deliveryOf = (
  line: Keys.AskLine,
  title: string,
  at: number,
): Omit<Inbox.Delivery, "event" | "reason" | "actor" | "state"> => ({
  repo: line.repo,
  subject: { type: "KeyAsk", id: line.id, title, url: line.url },
  involved: null,
  retiredMentionId: null,
  watch: null,
  look: false,
  admin: false,
  at,
});

/**
 * Tell a new ask to who may give it: `near`, those who answer for the agent, in order, each checked, the
 * nearest MAX_NEAR; then `saver`, whoever saved a key of the name, when that's somebody else. The saver never takes anyone's
 * place, nor comes before them: the agent reads who of `near` was told, and it would change when a key of the name is
 * there. All are told at once, so an ask takes no longer for the saver. Answers those told, and where the line stands.
 */
async function tellAsk(
  env: Env,
  at: AskAt,
  ask: Keys.Ask,
  agentLogin: string,
  near: readonly Omit<Keys.Told, "chain">[],
  saver: Omit<Keys.Told, "chain"> | null,
  mayGive: (personId: number) => Promise<boolean>,
): Promise<Keys.ToldBody> {
  const line = lineOf(env, at, ask);
  const tell = async (person: Keys.Told): Promise<readonly Keys.Told[]> => {
    if (!(await mayGive(person.id))) return [];
    const heard = await deliver(env, person.id, {
      ...deliveryOf(line, agentLogin + " would like " + at.what, ask.askedAt),
      event: "key-ask:" + at.scope + ":" + String(ask.id),
      reason: "key_ask",
      actor: { accountId: ask.agentId, kind: "Bot", ownerId: ask.ownerId },
      // It waits for them until it's answered, however often they look at it (inbox slots/asks.ts).
      state: { v: ask.askedAt, now: { ask: "1" }, was: { ask: "0" } },
    });
    return heard ? [person] : [];
  };
  const nearest = near.slice(0, Keys.MAX_NEAR);
  const heard = await Promise.all([
    ...nearest.map(({ id, login }) => tell({ id, login, chain: true })),
    ...(saver !== null && !nearest.some((p) => p.id === saver.id)
      ? [tell({ ...saver, chain: false })]
      : []),
  ]);
  return { told: heard.flat(), line };
}

/** The agent's home, on a seal for the agent alone: what it waits for, which its page and its goal's check read. */
async function waits(
  env: Env,
  ask: Keys.Ask,
  body: Omit<Waiting.Key, "agentId">,
): Promise<void> {
  await TenantClient.waitsForKey(
    {
      TenantDomain: env.TenantDomain,
      token: await mintRepoSeal(env.SERVICE_KEYS, {
        sub: { kind: "service", purpose: "authorize", for: ask.agentId },
        rid: crypto.randomUUID(),
      }),
    },
    { tenantId: ask.ownerId },
    body,
  );
}

/**
 * The agent's home hears that it waits for a repository's key, whoever was told: the agent reads this, so whether
 * somebody heard who doesn't answer for it mustn't show. The ask stands without it, so a
 * failure is logged alone: the agent may be asked to go on sooner than it need be.
 */
async function tellHome(
  env: Env,
  scope: string,
  ask: Keys.Ask,
  told: readonly Keys.Told[],
  repoId: number,
): Promise<void> {
  try {
    await waits(env, ask, {
      ask: scope + "." + String(ask.id),
      on: { account: Waiting.keyWaitsFor(told), repoId, at: ask.askedAt },
    });
  } catch (error) {
    console.error(
      failureLine(
        `keys asks ${scope}: the home of ask ${String(ask.id)}'s agent didn't hear`,
        error,
      ),
    );
  }
}

/**
 * The same home, once the ask is over. One that refuses (gone, or for good) is let go, since the asks after this one, of
 * agents with other homes, would wait on it. Its row stays, and the agent stops counting it as waiting after a week.
 */
async function endWait(env: Env, scope: string, ask: Keys.Ask): Promise<void> {
  try {
    await waits(env, ask, { ask: scope + "." + String(ask.id), on: null });
  } catch (error) {
    if (!(
      error instanceof HttpError &&
      error.status >= 400 &&
      error.status < 500
    ))
      throw error;
  }
}

/** An alarm for when the next ask over is due to be told; none when everybody has heard. */
async function ensureSending(storage: DurableObjectStorage): Promise<void> {
  const next = KeysSql.nextUntold(storage.sql);
  if (next !== undefined)
    await KeysAlarm.by(storage, Math.max(next, Date.now()));
}

/** The alarm: tell how the next ask ended, and set the next while there's another. */
async function sendOver(
  env: Env,
  storage: DurableObjectStorage,
  scope: string,
): Promise<void> {
  const ended = KeysSql.selectUntold(storage.sql, Date.now());
  if (ended !== undefined) await tellOver(env, storage, scope, ended);
  await ensureSending(storage);
}

/** How one ask ended, to each who hasn't heard. Whoever can't be told now is tried again, and the rest hear anyway. */
async function tellOver(
  env: Env,
  storage: DurableObjectStorage,
  scope: string,
  { ask, over, line, tries, agentTold }: KeysSql.AskUntold,
): Promise<void> {
  const { sql } = storage;
  const heard = async (
    who: string,
    tell: Promise<unknown>,
  ): Promise<boolean> => {
    try {
      await tell;
      return true;
    } catch (error) {
      console.error(
        failureLine(
          `keys asks ${scope}: how ask ${String(ask.id)} ended wasn't told to ${who}`,
          error,
        ),
      );
      return false;
    }
  };
  // Before the agent is woken, whose next rest reads it.
  const home = await heard("the agent's home", endWait(env, scope, ask));
  const agent =
    over.given ||
    agentTold ||
    // Ended by the agent's own going: there's no agent to tell.
    over.by === ask.agentId ||
    (await heard("the agent", sayNo(env, scope, ask, over)));
  // Asked before a line's place was kept, it stands until it's read.
  const people = await Promise.all(
    line === null
      ? []
      : ask.told.map((person) =>
          heard(
            "p" + String(person.id),
            deliver(env, person.id, {
              ...deliveryOf(line, "", over.at),
              event: "key-ask:" + scope + ":" + String(ask.id) + ":over",
              reason: null,
              actor: null,
              state: { v: over.at, now: { ask: "0" }, was: {} },
              quiet: true,
            }),
          ),
        ),
  );
  if (home && agent && people.every(Boolean)) {
    storage.transactionSync(() => KeysSql.askTold(sql, ask.id));
    return;
  }
  KeysSql.askTellLater(
    sql,
    ask.id,
    Date.now() +
      Math.min(
        KeysAlarm.RETRY_CAP_MS,
        RETRY_BASE_MS * 2 ** Math.min(tries, 20),
      ),
    agent && !over.given,
  );
}

/** To the asking agent alone, by the ask's row, through its own account, which wakes it: it may be waiting on this. */
async function sayNo(
  env: Env,
  scope: string,
  ask: Keys.Ask,
  over: Keys.AskOver,
): Promise<void> {
  const { by } = over;
  const people =
    by === null
      ? undefined
      : await DirectoryRead.accountsByIds(reads(env.directory), [by]);
  await env.SessionMovedQueue.send({
    kind: "key/declined",
    agentId: ask.agentId,
    ask: scope + "." + String(ask.id),
    name: ask.name,
    by: by === null ? null : (people?.get(by)?.login ?? "a person"),
    because: over.because,
  } satisfies Inbound.KeyDeclinedMessage);
}

export type { AskAt };
export { ensureSending, sendOver, tellAsk, tellHome };
