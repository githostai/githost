// A form's outcome across its redirect: the 303 carries it in the query string (`done=` or
// `failed=`, lib/collab-forms.ts `after`; `unsure=`; `purged=`, lib/account/deleted.ts), so a reload never repeats the action, and the page after
// shows it in its banner (lib/page.ts `flash`). Only githost's own redirect may put words there:
// the answer that carries the outcome also sets FLASH_COOKIE to its stamp, and a page opened with
// an outcome its cookie doesn't stamp is sent on without it (middleware.ts). The stamp is a
// digest, computed here (no subrequest), and the cookie can't be set from another site.

export const FLASH_COOKIE = "githost_flash";
/** Long enough for the redirect and a reload or two after it. */
export const FLASH_MAX_AGE = 300;

/**
 * `purged` is a repository just deleted for good: its list leaves it out, so only a true one may. `unsure` is
 * what may have been done, where githost didn't answer (lib/repo/unheard.ts). `undo` is what its Undo sends back
 * (Notifications' "Mark all read"). `worksat` is where a key just removed still works (lib/keys-removed.ts): a link
 * from elsewhere mustn't name a site to go and end it at. `keygone` is that key's number, left out of where else its name
 * is saved: a link from elsewhere mustn't hide one that's still there.
 */
const KEYS = [
  "done",
  "failed",
  "unsure",
  "purged",
  "undo",
  "worksat",
  "keygone",
] as const;

/** The outcome `url` carries, as one string to stamp; null when it carries none. */
export function carried(url: URL): string | null {
  const parts: string[] = [];
  for (const k of KEYS)
    for (const v of url.searchParams.getAll(k))
      if (v !== "") parts.push(`${k}=${v}`);
  return parts.length === 0 ? null : parts.join("\n");
}

/** The stamp of an outcome: its SHA-256, in hex. */
export async function stamp(outcome: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(outcome),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Whether an answer's address names `anchor` as where its outcome is, beside the outcome: the merge box, or a comment. */
export const saidAt = (anchor: string): boolean =>
  anchor === "merge" || anchor.startsWith("issuecomment-");

/** `url` without its outcome: where a page opened with an outcome nobody stamped is sent. */
export function without(url: URL): string {
  const out = new URL(url);
  for (const k of KEYS) out.searchParams.delete(k);
  // Where it was to be said (collab-forms.ts `after`) goes with it.
  if (saidAt(out.searchParams.get("at") ?? "")) out.searchParams.delete("at");
  return out.pathname + out.search;
}

/**
 * The Set-Cookie for a redirect that carries an outcome to this origin, or null when it carries
 * none (or goes elsewhere).
 */
export async function cookieFor(
  location: string | null,
  origin: URL,
  secure: boolean,
): Promise<string | null> {
  if (location === null) return null;
  let to: URL;
  try {
    to = new URL(location, origin);
  } catch {
    return null;
  }
  if (to.origin !== origin.origin) return null;
  const outcome = carried(to);
  if (outcome === null) return null;
  return `${FLASH_COOKIE}=${await stamp(outcome)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${FLASH_MAX_AGE}${secure ? "; Secure" : ""}`;
}

/** Whether `url`'s outcome is the one `cookie` stamps. */
export async function stamped(
  url: URL,
  cookie: string | undefined,
): Promise<boolean> {
  const outcome = carried(url);
  if (outcome === null) return true;
  return cookie !== undefined && cookie === (await stamp(outcome));
}
