// Push protection's bypass, on the Repo object with the viewer's seal: the unblock page reads a placeholder and
// takes its bypass. Only the pusher whose push named it may; anyone else gets the Repo's 404.
import {
  createBypass,
  getPlaceholder,
  type Placeholder,
} from "@githost/repo/secret-scanning-client";
import type * as SecretScanning from "@githost/repo/secret-scanning";
import { HttpError } from "@githost/lib/http-error";
import { allowedOf } from "../key-in-words";
import type { Services } from "../services/request";
import { onRepo } from "./collab";

export type { Placeholder };

/** GitHub's reasons, as its unblock page words them. */
export const REASON_WORDS: Readonly<Record<SecretScanning.Reason, string>> = {
  used_in_tests: "It's used in tests",
  false_positive: "It's a false positive",
  will_fix_later: "I'll fix it later",
};

export async function readPlaceholder(
  s: Services,
  repoId: number,
  placeholder: string,
): Promise<Placeholder> {
  return await onRepo(s, "unblock read", (a) =>
    getPlaceholder(a, repoId, placeholder),
  );
}

export async function allowSecret(
  s: Services,
  repoId: number,
  placeholder: string,
  reason: string,
): Promise<SecretScanning.Taken> {
  return await onRepo(s, "unblock allow", (a) =>
    createBypass(a, repoId, { reason, placeholder_id: placeholder }),
  );
}

/**
 * Allows what a form says isn't a real key (key-in-words.ts KEY_ALLOW): a call each, 3 at most, and none for a form that
 * says nothing. One that's gone, a day later, is refused again with a new placeholder.
 */
export async function allowKeys(
  s: Services,
  repoId: number,
  said: string,
): Promise<void> {
  for (const placeholder of allowedOf(said) ?? [])
    try {
      await allowSecret(s, repoId, placeholder, "false_positive");
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) throw e;
    }
}
