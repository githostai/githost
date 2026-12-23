// What a program in a terminal asks to have copied (OSC 52, `52;<where>;<base64>`): Claude Code's "c to copy" at
// its sign-in is one. Only ever a copy: `?` asks to read the clipboard, and a program never may, so it gets nothing.

/** The most a program may put on the clipboard at once, in base64: well past any link, key or file someone copies. */
const MOST = 1_000_000;

/** The text of an OSC 52 copy (its payload, after `52;`), or null for a read, an empty one or one that isn't text. */
export function copyOf(payload: string): string | null {
  const at = payload.indexOf(";");
  if (at === -1) return null;
  const data = payload.slice(at + 1);
  if (data === "" || data === "?" || data.length > MOST) return null;
  try {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The address a terminal's link opens, or null for one no browser should follow from here (`file:`, `javascript:`). */
export function linkOf(text: string): string | null {
  try {
    const url = new URL(text);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/**
 * The port of an address that means the machine it's printed on, `http://localhost:3000`: a browser elsewhere would open
 * its own computer's. 0.0.0.0 is how a server says it listens on every address there.
 */
export function localPortOf(text: string): number | null {
  const url = linkOf(text);
  if (url === null) return null;
  const { hostname, port, protocol } = new URL(url);
  if (
    !/^(?:(?:.+\.)?localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\])$/.test(
      hostname,
    )
  )
    return null;
  return port !== "" ? Number(port) : protocol === "https:" ? 443 : 80;
}
