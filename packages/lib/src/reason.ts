// Why a site administrator stepped in (githost#766), in their own words: one line, read by whoever it happened
// to. A front takes it from its request, and it goes with its calls to the object that writes the audit entry in
// REASON_HEADER, which keeps it beside the entry (audit-sql.ts), since an entry never holds free text.

/** The longest a reason may be. */
const MAX_REASON = 300;

/** Carries a reason from a front to an object, percent-encoded: a header's value is ASCII. */
const REASON_HEADER = "x-githost-reason";

/** `text` as one line: spaces and controls run together, and cut to MAX_REASON. Undefined where nothing's left. */
function reasonOf(text: string): string | undefined {
  const line = text
    // Half of a surrogate pair can't go in a header.
    .toWellFormed()
    .replace(
      /[\s\p{Cc}\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]+/gu,
      " ",
    )
    .trim();
  return line === ""
    ? undefined
    : Array.from(line).slice(0, MAX_REASON).join("");
}

/** The header that carries `reason`; none where there's none. */
const reasonHeader = (
  reason: string | undefined,
): Readonly<Record<string, string>> =>
  reason === undefined ? {} : { [REASON_HEADER]: encodeURIComponent(reason) };

/** The reason a request carries; undefined where it has none, or one that doesn't read. */
function readReason(headers: {
  get(name: string): string | null;
}): string | undefined {
  const value = headers.get(REASON_HEADER);
  if (value === null) return undefined;
  try {
    return reasonOf(decodeURIComponent(value));
  } catch {
    return undefined;
  }
}

export { MAX_REASON, REASON_HEADER, readReason, reasonHeader, reasonOf };
