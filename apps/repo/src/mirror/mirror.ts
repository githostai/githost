// The mirror aspect's types (the wiki's How-an-agent-uses-a-key-it-never-sees): githost's own push of a public
// repository's default branch and v* tags to a remote, through a saved key given to the mirror.
import type { MirrorResult } from "@githost/engine/contract";

/** Where a mirror pushes: `https://<host>/<path>.git`. */
interface Remote {
  readonly host: string;
  /** `owner/name`. */
  readonly path: string;
}

/** The mirror's last push, as it ended. */
interface LastPush {
  readonly at: number;
  /** The default branch's commit it pushed (or found there). */
  readonly sha: string | null;
  readonly ok: boolean;
  readonly bytes: number | null;
  readonly ms: number | null;
  /** Why it didn't go, when it didn't. */
  readonly error: string | null;
  /** Each ref's outcome. */
  readonly refs: MirrorResult["refs"];
}

/** GET /mirror: the mirror, or null when there's none. */
interface View {
  readonly remote: Remote;
  /** The saved key it pushes with, by name. */
  readonly key: { readonly name: string };
  /** What it mirrors: the default branch, and tags named v*. */
  readonly refs: readonly string[];
  readonly setBy: number;
  readonly setAt: number;
  readonly lastPush: LastPush | null;
  /** A push is running, or wanted now (within moments). */
  readonly pending: boolean;
  /** When it tries again after a push that didn't go; null when no try waits, or one is pending. */
  readonly retryAt: number | null;
}

/** PUT /mirror: `remote` as `host/owner/name`, and the saved key's name. */
interface PutBody {
  readonly remote: string;
  readonly key: string;
}

/** packs/mirror: push now if a push is due (the mirror's row says when), one pack job at a time. */
interface MirrorMessage {
  readonly type: "packs/mirror";
}

export type { LastPush, MirrorMessage, PutBody, Remote, View };
