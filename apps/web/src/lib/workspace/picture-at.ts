/**
 * The file on the machine that a Markdown file at `from` means by a picture's address: `docs/a.png`, `../a.png`. Null
 * where it means none: another host's, one from the root of a repository (which a path here doesn't tell), or one
 * above everything shown.
 */
export function pictureAt(from: string, src: string): string | null {
  if (src === "" || /^([a-z][a-z\d+.-]*:|[/\\#?])/i.test(src)) return null;
  let named: string;
  try {
    named = decodeURIComponent(src.replace(/[?#].*$/, ""));
  } catch {
    return null;
  }
  const at = from.split("/").slice(0, -1);
  for (const part of named.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") at.push(part);
    else if (at.pop() === undefined) return null;
  }
  return at.length === 0 ? null : at.join("/");
}
