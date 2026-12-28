// A key in words that no repository holds (githost#1168): an agent's status, a Project's text, a bio. Looked for by the
// object that stores them, before it does, and refused. A repository's own words are looked at in apps/repo's
// leaked-words.ts, which can also offer the repository's way through for a key that isn't real. Here there's none: words
// explain a key's form as well with the end left off, and nothing runs them.
//
// Finding them waits for nothing, so a look between a write's guards and the write lets no other write in between.
import type { Queue } from "@cloudflare/workers-types";
import type * as Audit from "./audit.ts";
import { credentialHash } from "./claims-cache.ts";
import { failureLine } from "./failure-line.ts";
import { HttpError } from "./http-error.ts";
import type * as Inbound from "./inbound.ts";
import { findLeaks, type Leak, MAX_LEAKS } from "./leaked.ts";
import { findOutside, kindOf } from "./outside-tokens.ts";

/** One text of a write: where a refusal says the key is ("its title"), what's written now, and what it said before. */
interface Written {
  readonly where: string;
  readonly now: string | null | undefined;
  readonly was?: string | null | undefined;
}

/** The keys that are new to what's written. Never logged, nor told to anyone: `own` holds githost tokens' texts. */
interface KeysWritten {
  /** githost's own tokens, for whoever ends them. */
  readonly own: readonly Pick<Leak, "token" | "accountId">[];
  /** Each key once, as a refusal names it: "Stripe API Key in its text line 2". */
  readonly named: readonly string[];
  /** Where whoever holds another service's key ends it. */
  readonly ends: readonly string[];
}

const utf8 = new TextEncoder();
const latin1 = new TextDecoder("latin1");

/** A key in one text: its own characters, and what it is. */
interface Key {
  readonly secret: string;
  readonly start: number;
  readonly name: string;
  readonly end?: string | undefined;
  readonly own?: Leak | undefined;
}

/** Every key in `bytes`, however many: past a limit, a new one would go in unseen. */
function keysIn(bytes: Uint8Array): Key[] {
  return [
    ...findLeaks(bytes, Infinity).leaks.map((l) => ({
      secret: l.token,
      start: l.start,
      name: "githost credential",
      own: l,
    })),
    ...findOutside(bytes).map((k) => {
      const kind = kindOf(k.type);
      return {
        secret: latin1.decode(bytes.subarray(k.start, k.end)),
        start: k.start,
        name: kind?.name ?? k.type,
        end: kind?.end,
      };
    }),
  ];
}

const lineOf = (bytes: Uint8Array, at: number): number => {
  let line = 1;
  for (let i = 0; i < at; i++) if (bytes[i] === 0x0a) line += 1;
  return line;
};

/**
 * The keys in what's written that no text of it held before, or undefined when there are none. An old one, from before
 * githost looked, would otherwise stop every later edit, the one that takes it out included.
 */
function keysNewIn(texts: readonly Written[]): KeysWritten | undefined {
  const changed = texts.flatMap((t) =>
    typeof t.now !== "string" || t.now === "" || t.now === t.was
      ? []
      : [{ where: t.where, bytes: utf8.encode(t.now) }],
  );
  const found = changed.flatMap(({ where, bytes }) =>
    keysIn(bytes).map((key) => ({ key, where, bytes })),
  );
  if (found.length === 0) return undefined;
  const seen = new Set(
    texts.flatMap((t) =>
      typeof t.was === "string"
        ? keysIn(utf8.encode(t.was)).map((k) => k.secret)
        : [],
    ),
  );
  const fresh = found.filter(({ key }) => {
    if (seen.has(key.secret)) return false;
    seen.add(key.secret);
    return true;
  });
  if (fresh.length === 0) return undefined;
  const shown = fresh.slice(0, MAX_LEAKS);
  return {
    own: fresh.flatMap(({ key }) => key.own ?? []).slice(0, MAX_LEAKS),
    named: [
      ...shown.map(
        ({ key, where, bytes }) =>
          `${key.name} in ${where} line ${String(lineOf(bytes, key.start))}`,
      ),
      ...(fresh.length > shown.length ? ["and more beyond these"] : []),
    ],
    ends: [...new Set(shown.flatMap(({ key }) => key.end ?? []))],
  };
}

/**
 * What a refusal says: what was found and where, never its text, then what to do. `what` is the write, to whoever made
 * it: "this status". `ending`: whether the githost tokens in it were sent to be ended. It ends without a full stop, as
 * an HttpError's message does: a page puts its own after it.
 */
function refusedKeys(what: string, keys: KeysWritten, ending: boolean): string {
  const own = keys.own.length > 0;
  return [
    `Secret scanning refused ${what}, and none of it was kept: it holds a key: ${keys.named.join("; ")}.`,
    own && !ending
      ? "The githost credential couldn't be sent to be ended just now: try again so it is, then take it out."
      : "Take it out, then try again.",
    `If it's made up, as in an example, shorten it, such as ${own ? "ghp_…" : "sk_live_…"}.`,
    ...(own && ending
      ? [
          "If the githost credential is live, it's being ended. A computer's key (ghn_) isn't: end that by running `githost-runner leave` on that computer.",
        ]
      : []),
    ...(keys.ends.length === 0
      ? []
      : [
          `If it's live, end it where it was made, since it has left where it was kept: ${keys.ends.join(", ")}.`,
        ]),
  ]
    .join(" ")
    .replace(/\.$/, "");
}

/** The write a refusal is for: "this status" to whoever made it, "a status" to whoever a githost token in it belongs to. */
interface Write {
  readonly what: string;
  readonly place: string;
  readonly by: Pick<Audit.Actor, "by" | "login">;
}

/**
 * Sends the githost tokens in it to be ended (githost-credential-leaked), one message to each holder in one sendBatch.
 * Whether they were sent. A holder hears what kind of write it was, and which agent's when it's their own, never whose
 * else or which one.
 */
async function sendOwn(
  queue: Pick<Queue, "sendBatch">,
  { place, by: { by, login } }: Write,
  own: KeysWritten["own"],
): Promise<boolean> {
  try {
    const holders = new Map<number, string[]>();
    for (const { token, accountId } of own)
      holders.set(accountId, [
        ...(holders.get(accountId) ?? []),
        await credentialHash(token),
      ]);
    const agent = login?.split("/").at(-1);
    await queue.sendBatch(
      [...holders].map(([accountId, hashes]) => {
        const body: Inbound.CredentialLeakedMessage = {
          kind: "credential-leaked",
          accountId,
          hashes,
          where:
            agent !== undefined && by?.owner === accountId
              ? `in ${place} by ${agent}`
              : `in ${place} on githost`,
          kept: false,
        };
        return { body };
      }),
    );
    return true;
  } catch (error) {
    console.error(
      failureLine(`githost tokens in ${place} not sent to be ended`, error),
    );
    return false;
  }
}

/** The refusal a write throws for the keys in it, once githost's own are sent to be ended: 1 call, and none without them. */
async function refusalOf(
  queue: Pick<Queue, "sendBatch">,
  write: Write,
  keys: KeysWritten,
): Promise<HttpError> {
  const ending = keys.own.length > 0 && (await sendOwn(queue, write, keys.own));
  return new HttpError({
    status: 422,
    type: "credential-found",
    message: refusedKeys(write.what, keys, ending),
  });
}

export type { KeysWritten, Write, Written };
export { keysNewIn, refusalOf, refusedKeys };
