// The hash a conversation's piece is sent with, as githost-runner states it (docs/contributing/runners.md):
// githost keeps no piece it can't check, so whatever stands in for a runner states one too.
import { createHash } from "node:crypto";

/** The header that states `body`'s sha256. */
const stated = (
  body: string | Uint8Array,
): { readonly "content-digest": string } => ({
  "content-digest": `sha-256=:${createHash("sha256").update(body).digest("base64")}:`,
});

export { stated };
