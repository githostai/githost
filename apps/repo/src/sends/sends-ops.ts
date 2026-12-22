// Making what a box sent, once (sends.ts). The look and the write are one transaction with nothing awaited
// between them, so two of the same that arrive together still make one, and one that's refused or fails
// leaves no row: its id works once that's put right.
import { HttpError } from "@githost/lib/http-error";
import type { Claims } from "@githost/lib/claims";
import * as Parse from "../issues/issues-parse.ts";
import { decidingClaims } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Sends from "./sends.ts";
import * as SendsSql from "./sends-sql.ts";

/** A box's id: a random UUID, or what a client of the API chose for its Idempotency-Key (as auth takes one). */
const ID = /^[\x21-\x7e]{1,255}$/;

const hex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

const refuse = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};

/** `id` as a box's; 422 for one that isn't. */
const parseId = (id: string): string =>
  ID.test(id)
    ? id
    : refuse(
        422,
        "validation",
        "a send's id is 1 to 255 visible ASCII characters with no space, such as a UUID",
      );

/** A send's id and the digest of its words. */
interface Sending {
  readonly id: string;
  readonly said: string;
}

/**
 * `id` as it's kept: a CI job's under the job, each attempt a job of its own. All of a repository's jobs write
 * as one author, and a workflow that names its key once sends it in every run: none may be taken for another's.
 */
function keptAs(claims: Claims | undefined, id: string): string {
  const c = decidingClaims(claims);
  return c?.kind === "job" ? `${String(c.job)}/${id}` : id;
}

/** The id a request's `body` carries, with the digest of the `words` it sends; undefined for none. */
async function sending(
  { claims }: Pick<Repo.ContextAccess, "claims">,
  body: unknown,
  words: unknown,
): Promise<Sending | undefined> {
  const id = Parse.optStr(Parse.record(body)["sentId"], "sentId");
  if (id === undefined) return undefined;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(words)),
  );
  return { id: keptAs(claims, parseId(id)), said: hex(digest) };
}

/** How one kind is made, and read again. */
interface Making<T> {
  readonly authorId: number;
  readonly kind: Sends.SentKind;
  /** The issue or pull request it's on; undefined for one being opened. */
  readonly on: number | undefined;
  readonly make: () => T;
  readonly madeOf: (made: T) => Pick<Sends.Made, "number" | "made">;
  /** What an earlier send made, as it stands now; undefined where it's been deleted. */
  readonly read: (sent: SendsSql.Row) => T | undefined;
}

/**
 * Makes what was sent, unless a send with the same id from the same author already did: then what that one
 * made. 422 where the id made something else, 410 where what it made has been deleted since, 409 where its
 * author was told it made nothing: none of them is made again.
 */
function once<T>(
  context: Repo.Context,
  sent: Sending | undefined,
  m: Making<T>,
  now: number,
): T | Sends.Answered<T> {
  if (sent === undefined) return m.make();
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const before = SendsSql.select(sql, m.authorId, sent.id);
    if (before === undefined) {
      const made = m.make();
      SendsSql.insert(sql, m.authorId, sent.id, {
        kind: m.kind,
        ...m.madeOf(made),
        said: sent.said,
        at: now,
      });
      return made;
    }
    if (before.kind === "withdrawn")
      return refuse(
        409,
        "withdrawn",
        "This wasn't posted: its sender had already been told so. Send it again with a new id.",
      );
    if (
      before.kind !== m.kind ||
      (m.on !== undefined && before.number !== m.on)
    )
      return refuse(
        422,
        "validation",
        "That id was already used here for something else. Give each send its own.",
      );
    const made = m.read(before);
    if (made === undefined)
      return refuse(
        410,
        "gone",
        "This was posted, and has been deleted since. It wasn't posted again.",
      );
    return { ...made, sentBefore: { same: before.said === sent.said } };
  });
}

/** What the caller's send `id` made. Where that's nothing it's withdrawn, so the answer stays true. */
function settle(
  context: Repo.Context,
  authorId: number,
  id: string,
  now: number,
): Sends.Settled {
  const { sql } = context;
  parseId(id);
  const row = SendsSql.select(sql, authorId, id);
  if (row === undefined) {
    SendsSql.insert(sql, authorId, id, {
      kind: "withdrawn",
      number: 0,
      made: 0,
      said: "",
      at: now,
    });
    return { sent: null };
  }
  const { kind, number, made, at } = row;
  return { sent: kind === "withdrawn" ? null : { kind, number, made, at } };
}

export { once, parseId, sending, settle };
