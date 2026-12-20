// The images a comment shows from its own repository (githost/githost#482): what its ⋯ menu offers to
// delete. Only those kept here count, found by their address, `/<owner>/<repo>/images/<id>`, whatever
// the host before it; an image from anywhere else is someone else's to take down.

/** An image a comment shows from its repository: its id, and the sentence it was given. */
export interface CommentImage {
  readonly id: string;
  readonly alt: string;
}

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Each image `body` shows from repository `fullName` (`owner/name`), once each, in order. */
export function imagesIn(
  body: string | null,
  fullName: string,
): readonly CommentImage[] {
  if (body === null || body === "") return [];
  const at = new RegExp(
    String.raw`!\[((?:\\.|[^\]\\])*)\]\(\s*<?(?:https?://[^/\s)]+)?/` +
      escaped(fullName) +
      String.raw`/images/([A-Za-z0-9_-]+)>?(?:\s[^)]*)?\)`,
    "gi",
  );
  const seen = new Set<string>();
  const found: CommentImage[] = [];
  for (const m of body.matchAll(at)) {
    const id = m[2];
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    found.push({ id, alt: (m[1] ?? "").replace(/\\(.)/g, "$1").trim() });
  }
  return found;
}

/** What a page says after an image's delete (lib/repo/images deleteFrom): done, or its own words. */
export async function deletedSaid(
  res: Response,
): Promise<{ done: string } | { failed: string }> {
  if (res.ok) return { done: "Image deleted." };
  const json: unknown = await res.json().catch(() => undefined);
  const message =
    typeof json === "object" && json !== null && "message" in json
      ? json.message
      : undefined;
  return {
    failed:
      typeof message === "string" && message !== ""
        ? message
        : "It wasn't deleted. Try again.",
  };
}
