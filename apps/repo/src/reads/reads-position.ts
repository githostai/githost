// What a reader of the merged events is given to say where they are, and which event is which.
//
// The feed numbers an owner's events as they come, and the merge orders by those numbers (reads-merge.ts).
// They stay inside. A cursor leaves sealed, AES-GCM bound to its reader and padded to a length its count
// of sources alone decides, and each event's `seq` leaves as an id: the same for every reader, its owner
// included, and no order. Both keys are derived from DATA_KEYS: a cursor sealed under any key still there
// opens, and ids are the first key's, so they change once when it does.
import { b64url, unb64url } from "@githost/lib/bytes";
import { HttpError } from "@githost/lib/http-error";
import { rawRing } from "../tenant/directory/directory-cursor.ts";
import * as Merge from "./reads-merge.ts";
import type * as Reads from "./reads.ts";

/** A merged cursor's prefix, sealed or not: fronts pass on anything of this shape. */
const PREFIX = "c1.";
const IV_BYTES = 12;
/** One source's `[tenantId,"seq:floor"],` is at most 57 characters: three numbers to 2^53, and 9 around them. */
const SOURCE_BYTES = 64;
/** An event's id is this many bytes of its hash, less 4 bits: 52, a whole number in JSON. */
const ID_BYTES = 7;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface PositionKeys {
  /** Seals cursors under the first; opens under any. */
  readonly cursors: readonly CryptoKey[];
  readonly ids: CryptoKey;
}

const kept = new Map<string, Promise<PositionKeys>>();

async function derive(text: string): Promise<PositionKeys> {
  const bases = await Promise.all(
    rawRing(text).map((e) =>
      crypto.subtle.importKey("raw", e.raw, "HKDF", false, ["deriveKey"]),
    ),
  );
  const [first] = bases;
  if (first === undefined) throw new Error("DATA_KEYS has no key");
  const use = (info: string) => ({
    name: "HKDF",
    hash: "SHA-256",
    salt: new Uint8Array(0),
    info: encoder.encode(info),
  });
  return {
    cursors: await Promise.all(
      bases.map((base) =>
        crypto.subtle.deriveKey(
          use("githost events cursor v1"),
          base,
          { name: "AES-GCM", length: 256 },
          false,
          ["encrypt", "decrypt"],
        ),
      ),
    ),
    ids: await crypto.subtle.deriveKey(
      use("githost event id v1"),
      first,
      { name: "HMAC", hash: "SHA-256", length: 256 },
      false,
      ["sign"],
    ),
  };
}

function keysOf(text: string): Promise<PositionKeys> {
  let keys = kept.get(text);
  if (keys === undefined) {
    keys = derive(text);
    kept.set(text, keys);
  }
  return keys;
}

/** Whose cursor it is: a principal's id, or null for a stranger. */
type ReaderId = number | null;

const boundTo = (reader: ReaderId): Uint8Array<ArrayBuffer> =>
  encoder.encode(reader === null ? "public" : String(reader));

async function seal(
  keys: PositionKeys,
  reader: ReaderId,
  cursor: string,
): Promise<string> {
  const sources = Merge.decodeCursor(cursor).size;
  const [key] = keys.cursors;
  if (key === undefined) throw new Error("DATA_KEYS has no key");
  const text = unb64url(cursor.slice(PREFIX.length));
  if (text === undefined || text.length > sources * SOURCE_BYTES)
    throw new Error("Not a merged cursor");
  // JSON, which spaces may follow.
  const plain = new Uint8Array(sources * SOURCE_BYTES).fill(0x20);
  plain.set(text);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: boundTo(reader) },
      key,
      plain,
    ),
  );
  const out = new Uint8Array(IV_BYTES + sealed.length);
  out.set(iv);
  out.set(sealed, IV_BYTES);
  return PREFIX + b64url(out);
}

/**
 * The merge's own cursor from one `given` this reader; null for none. Anything else is 410
 * `cursor-gone`, as a position past the window is: whoever follows by it starts again from the newest.
 */
async function open(
  dataKeys: string,
  reader: ReaderId,
  given: string | null,
): Promise<string | null> {
  if (given === null) return null;
  const bytes = given.startsWith(PREFIX)
    ? unb64url(given.slice(PREFIX.length))
    : undefined;
  if (bytes !== undefined && bytes.length > IV_BYTES)
    for (const key of (await keysOf(dataKeys)).cursors)
      try {
        const plain = await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: bytes.slice(0, IV_BYTES),
            additionalData: boundTo(reader),
          },
          key,
          bytes.slice(IV_BYTES),
        );
        return PREFIX + b64url(encoder.encode(decoder.decode(plain).trimEnd()));
      } catch {
        // Sealed under another key, or never by this read.
      }
  throw new HttpError({
    status: 410,
    type: "cursor-gone",
    message:
      "cursor is not one this feed gave you; start again from the newest",
  });
}

async function idOf(
  key: CryptoKey,
  tenantId: number,
  seq: number,
): Promise<number> {
  const hash = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(String(tenantId) + ":" + String(seq)),
    ),
  );
  return hash
    .subarray(0, ID_BYTES)
    .reduce((n, b, i) => n * 256 + (i === 0 ? b & 0x0f : b), 0);
}

/** The merge's `answer` as it leaves for `reader`: its cursors sealed, and each event under its id. */
async function given(
  dataKeys: string,
  reader: ReaderId,
  answer: Reads.EventsAnswer,
): Promise<Reads.EventsAnswer> {
  const keys = await keysOf(dataKeys);
  const sealed = (cursor: string | null): Promise<string> | null =>
    cursor === null ? null : seal(keys, reader, cursor);
  const [cursor, tail, events] = await Promise.all([
    sealed(answer.cursor),
    sealed(answer.tail),
    Promise.all(
      answer.events.map(async (e) => ({
        ...e,
        seq: await idOf(keys.ids, e.tenantId, e.seq),
      })),
    ),
  ]);
  return { ...answer, events, cursor, tail };
}

export { given, open };
