// Other services' keys, by the formats in the engine's outside-tokens.json, whose own scan of a push is
// crates/engine/src/outside.rs: what a format needs to be there, and what each field means, is said in its head.
// Here they're found in a transcript (leaked.ts has githost's own), and named to whoever's push held one.
import formats from "../../../crates/engine/outside-tokens.json" with { type: "json" };

/** A service's kind of key. */
interface Kind {
  /** GitHub's name for it, where GitHub has one: `npm_access_token`. */
  readonly type: string;
  /** To a person: "npm Access Token". */
  readonly name: string;
  /** Where whoever holds it ends it. */
  readonly end: string;
}

interface Format extends Kind {
  readonly starts: string;
  readonly rest: string;
  readonly crc?: boolean;
  readonly distinct?: number;
  readonly mixed?: number;
}

const list: readonly Format[] = formats;
const rests = list.map((f) => new RegExp(f.rest, "dy"));
const byStart = new Map(list.map((f, i) => [f.starts, i]));
const STARTS = new RegExp(
  list
    .map((f) => f.starts.replaceAll(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`))
    .join("|"),
  "g",
);
/** The longest a match is, as the engine looks from each start. */
const LONGEST = 256;

/** The kind of a type, or undefined for one that isn't in the list. */
const kindOf = (type: string): Kind | undefined =>
  list.find((f) => f.type === type);

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** GitHub's and npm's checksum: CRC32 of the 30 characters before it, in base62, padded to 6. */
function isChecked(body: string): boolean {
  let crc = -1;
  for (let i = 0; i < 30; i++) {
    crc ^= body.charCodeAt(i);
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0);
  }
  let n = ~crc >>> 0;
  let sum = "";
  for (let i = 0; i < 6; i++) {
    sum = DIGITS.charAt(n % 62) + sum;
    n = Math.floor(n / 62);
  }
  return body.slice(30) === sum;
}

const latin1 = new TextDecoder("latin1");

/** A key found: its type, and where its secret is, past what every key of its kind starts with. */
interface OutsideKey {
  readonly type: string;
  readonly start: number;
  readonly end: number;
}

/** The keys in `bytes`, in order: each byte read as one character, so offsets are byte offsets. */
function findOutside(bytes: Uint8Array): OutsideKey[] {
  const text = latin1.decode(bytes);
  const found: OutsideKey[] = [];
  for (const m of text.matchAll(STARTS)) {
    const i = byStart.get(m[0]);
    const f = i === undefined ? undefined : list[i];
    const re = i === undefined ? undefined : rests[i];
    if (f === undefined || re === undefined) continue;
    const from = m.index + f.starts.length;
    const near = text.slice(from, m.index + LONGEST);
    re.lastIndex = 0;
    const at = re.exec(near)?.indices;
    const whole = at?.[0];
    if (whole === undefined || /[\w-]/.test(near.charAt(whole[1]))) continue;
    const [start, end] = at?.[1] ?? whole;
    const secret = near.slice(start, end);
    if (
      (f.crc === true
        ? isChecked(secret)
        : new Set(secret).size >= (f.distinct ?? 0)) &&
      secret.replaceAll(/[^A-Z]/g, "").length >= (f.mixed ?? 0) &&
      secret.replaceAll(/[^a-z]/g, "").length >= (f.mixed ?? 0) &&
      // githost's own stand-in for a key (the engine's stand-in.ts), and AWS's own example.
      !secret.includes("githostStandIn") &&
      !secret.endsWith("EXAMPLEKEY")
    )
      found.push({ type: f.type, start: from + start, end: from + end });
  }
  return found;
}

export type { Kind, OutsideKey };
export { findOutside, kindOf, LONGEST };
