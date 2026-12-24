// What's stored of a transcript append: the conversation in it, as the session page shows it, and nothing
// else its sender's file holds (@githost/lib/conversation), without githost's credentials or other
// services' keys (docs/contributing/secrets.md). Done at the agent's own object before the bytes are
// stored, which is the only way a session's text reaches a reader.
//
// - A line keeps its length, spaces filling what was taken out, so offsets hold.
// - A line cut across two appends, as only one longer than an append is, keeps nothing in either. So no
//   part of a credential is ever stored.
// - Every credential's secret is written over with `*`, byte for byte.
// - A credential of the agent or of an account in its chain (its person, its organization chain) is
//   redacted and nothing more: everyone who can read the transcript already answers for the agent,
//   and an agent that prints its environment doesn't lose its session mid-turn.
// - Anyone else's is ended at their account: one call each for at most MAX_REVOKE_NOW accounts, then
//   a transcript/leaked message each, on this object's queue.
//
// Another service's key is written over the same way, whoever's it is, and nothing more: githost can't end it.
//
// Nothing is logged of a credential but its account and where it was: never its text or its hash.
import { errorText } from "@githost/lib/failure-line";
import { credentialHash } from "@githost/lib/claims-cache";
import { keepConversation } from "@githost/lib/conversation";
import { HttpError } from "@githost/lib/http-error";
import { findLeaks, redact, type Leak } from "@githost/lib/leaked";
import { findOutside } from "@githost/lib/outside-tokens";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import * as LeakedOps from "../credential/leaked-ops.ts";
import { signService } from "../sign.ts";
import type * as Transcript from "./transcript.ts";
import * as TranscriptSql from "./transcript-sql.ts";

const LINE_END = 0x0a;

/** Most other accounts one append calls: the rest are queued, a message each. */
const MAX_REVOKE_NOW = 4;

/** Ending another account's leaked credentials, off the append's request. */
interface TranscriptLeakedMessage {
  readonly type: "transcript/leaked";
  readonly accountId: number;
  readonly hashes: readonly string[];
  readonly where: string;
}

/** An append's bytes as they're to be stored, and their last, which says whether the next begins inside a line. */
interface Scanned {
  readonly stored: Uint8Array;
  readonly tail: Uint8Array;
}

/**
 * What to store of `bytes`, appended at `start`, at the same length: the conversation in them, with every
 * key written over. githost's credentials outside the agent's chain are ended (answerLeaks).
 */
async function scanAppend(
  access: Account.ContextAccess,
  ref: Transcript.Ref,
  start: number,
  bytes: Uint8Array,
): Promise<Scanned> {
  const before = TranscriptSql.selectTail(access.context.sql, ref, start).at(
    -1,
  );
  const stored = await scan(
    access,
    { session: ref.session, offset: start },
    bytes,
    before !== undefined && before !== LINE_END,
  );
  return { stored, tail: stored.slice(-1) };
}

/**
 * The same for a subagent's conversation, sent whole each time (githost/githost#612): nothing in it is told by
 * its offset, so the lines with nothing kept go, and the spaces. So do the lines its file begins with that repeat
 * what was typed in the session that started it: they're no part of what it did, and may be older than its
 * person's yes. Only here, since nobody has made sure that a session's own file never marks a person's words so.
 */
async function scanSubagent(
  access: Account.ContextAccess,
  ref: Transcript.Ref,
  bytes: Uint8Array,
): Promise<Uint8Array> {
  const stored = await scan(
    access,
    { session: ref.session, offset: 0 },
    withoutForwarded(bytes),
    false,
  );
  const lines = new TextDecoder().decode(stored).split("\n");
  return new TextEncoder().encode(
    lines
      .map((l) => l.trimEnd())
      .filter((l) => l !== "")
      .map((l) => l + "\n")
      .join(""),
  );
}

/** Whether Claude Code put this line in a subagent's file for what was typed in the session that started it. */
function isForwarded(line: string): boolean {
  if (!line.includes('"forwardedIntent"')) return false;
  try {
    const of: unknown = JSON.parse(line);
    if (typeof of !== "object" || of === null || !("attachment" in of))
      return false;
    const { attachment } = of;
    return (
      typeof attachment === "object" &&
      attachment !== null &&
      "forwardedIntent" in attachment
    );
  } catch {
    return false;
  }
}

function withoutForwarded(bytes: Uint8Array): Uint8Array {
  const lines = new TextDecoder().decode(bytes).split("\n");
  return new TextEncoder().encode(
    lines.filter((l) => !isForwarded(l)).join("\n"),
  );
}

/** What to store of `bytes`, whole lines but for the first where they begin inside one (`midLine`). */
async function scan(
  access: Account.ContextAccess,
  where: { readonly session: string; readonly offset: number },
  bytes: Uint8Array,
  midLine: boolean,
): Promise<Uint8Array> {
  const { context } = access;
  const found = findLeaks(bytes, Number.POSITIVE_INFINITY).leaks;
  if (found.length > 0) await answerLeaks(context, access.rid, where, found);
  const redacted = redact(bytes, found).slice();
  const outside = findOutside(bytes);
  for (const k of outside) redacted.fill(0x2a, k.start, k.end);
  if (outside.length > 0)
    console.log(
      JSON.stringify({
        event: "outside-keys-redacted",
        accountId: context.entity.accountId,
        session: where.session,
        types: [...new Set(outside.map((k) => k.type))],
      }),
    );
  return keepConversation(redacted, midLine);
}

/**
 * What's done with the credentials an append's scan found (the policy above); the caller writes
 * `*` over every one's secret. `found` are offsets into the append, which is at the transcript's
 * `offset`. The agent's chain's are only logged; anyone else's are ended at their account. A computer's
 * key isn't ended, so its owner is told of it, in the chain or not. One call each for at most
 * MAX_REVOKE_NOW accounts, then a transcript/leaked message each.
 */
async function answerLeaks(
  context: Account.Context,
  rid: string,
  where: { readonly session: string; readonly offset: number },
  found: readonly Leak[],
): Promise<void> {
  const self = context.entity.accountId;
  const chain = chainOf(context);
  const others = new Map<number, string[]>();
  const computers = new Map<number, Set<string>>();
  for (const l of found) {
    if (l.token.startsWith("ghn_")) {
      // A computer is a person's or an organization's, never this agent's.
      if (l.accountId === self) continue;
      const of = computers.get(l.accountId) ?? new Set();
      of.add(await credentialHash(l.token));
      computers.set(l.accountId, of);
      continue;
    }
    if (chain.has(l.accountId)) {
      console.log(
        JSON.stringify({
          event: "credential-redacted",
          accountId: self,
          of: l.accountId,
          session: where.session,
          offset: where.offset + l.start,
        }),
      );
      continue;
    }
    const hash = await credentialHash(l.token);
    others.set(l.accountId, [...(others.get(l.accountId) ?? []), hash]);
  }
  const told = [
    ...[...others].map(([accountId, hashes]) => ({
      accountId,
      hashes,
      where: whereFor(chain, accountId, where.session),
    })),
    ...[...computers].map(([accountId, hashes]) => ({
      accountId,
      hashes: [...hashes],
      where: chain.has(accountId)
        ? `in a conversation of ${possessive(context.entity.login)}`
        : whereFor(chain, accountId, where.session),
    })),
  ];
  let called = 0;
  for (const { accountId, hashes, where: said } of told)
    for (let i = 0; i < hashes.length; i += LeakedOps.MAX_LEAKED_HASHES) {
      const message: TranscriptLeakedMessage = {
        type: "transcript/leaked",
        accountId,
        hashes: hashes.slice(i, i + LeakedOps.MAX_LEAKED_HASHES),
        where: said,
      };
      if (called < MAX_REVOKE_NOW) {
        called += 1;
        if (await endElsewhere(context, message, rid)) continue;
      }
      QueueSql.enqueue(context.sql, message, {
        priority: Queue.PRIORITY_BACKGROUND,
      });
    }
}

/**
 * Where a credential was found, in words for its holder `accountId`: the agent's own people (its chain)
 * hear which session; anyone else hears only that it was an agent's transcript, never another owner's
 * session id or that the agent is theirs.
 */
function whereFor(
  chain: ReadonlySet<number>,
  accountId: number,
  session: string,
): string {
  return chain.has(accountId)
    ? `in a transcript of one of your agent's sessions (${session})`
    : "in an agent's session transcript on githost";
}

/** An agent's own name (`sam/scout`: "scout") as whose something is: "scout's", "price-tables'". */
function possessive(login: string): string {
  const name = login.slice(login.lastIndexOf("/") + 1);
  return name.endsWith("s") ? `${name}'` : `${name}'s`;
}

/** The accounts whose credentials only get redacted here: the agent, its person, its chain. */
function chainOf(context: Account.Context): ReadonlySet<number> {
  const { entity, sql } = context;
  const ids = new Set<number>([entity.accountId]);
  if (entity.type === "Bot") ids.add(entity.ownerId);
  for (const id of AgentsSql.selectTree(sql, entity.accountId)?.chain ?? [])
    ids.add(id);
  return ids;
}

/** End `message`'s credentials at their account (1): whether it answered. */
async function endElsewhere(
  context: Account.Context,
  message: TranscriptLeakedMessage,
  rid: string,
): Promise<boolean> {
  try {
    await CredentialClient.postLeaked(
      {
        AccountDomain: context.env.AccountDomain,
        token: await signService({
          keys: context.env.SERVICE_KEYS,
          purpose: "leaked",
          aud: ["auth"],
          acting: { for: message.accountId },
          rid,
        }),
      },
      { accountId: message.accountId },
      {
        hashes: message.hashes,
        where: message.where,
        // None of it is stored.
        kept: false,
      },
    );
    return true;
  } catch (error) {
    // No such account here: a token of the right shape that names an account this instance never
    // made (one printed from another instance, or a test's), so there's nothing to end. Done.
    if (error instanceof HttpError && error.status === 404) {
      console.log(
        JSON.stringify({
          event: "credential-leaked-no-account",
          accountId: message.accountId,
        }),
      );
      return true;
    }
    console.error(
      JSON.stringify({
        event: "credential-leaked-failed",
        accountId: message.accountId,
        error: errorText(error),
      }),
    );
    return false;
  }
}

/** The queued end of another account's leaked credentials: throws to be retried. */
async function receiveLeaked(
  context: Account.Context,
  message: TranscriptLeakedMessage,
): Promise<void> {
  if (!(await endElsewhere(context, message, crypto.randomUUID())))
    throw new Error("leaked credentials not ended yet");
}

export type { TranscriptLeakedMessage as LeakedMessage, Scanned };
export {
  MAX_REVOKE_NOW,
  chainOf,
  receiveLeaked,
  scanAppend,
  scanSubagent,
  whereFor,
};
