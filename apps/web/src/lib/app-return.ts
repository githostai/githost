// Where a connected app comes from and goes back to, in words, for the page that approves one (connect.astro) and
// the one that lists them (settings/connections.astro).

/** A URL's host, or the text itself when it isn't one. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Whether an app's return address is on the computer the browser is on, as a program's such as Claude Code is. Its host
 * and port ("localhost:61695") tell most people nothing, so it's said in words (githost#583).
 */
export function onThisComputer(url: string): boolean {
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}
