import { formatKeyId } from "@githost/lib/key-place";
import * as SecretPlace from "@githost/lib/secret-place";
import { orgSettingsPath, settingsPath } from "../format.ts";

/** Whose keys: the viewer's own, or those of an organization they own. */
export interface KeysPlace {
  readonly kind: "user" | "organization";
  readonly id: number;
  readonly login: string;
}

/** Their log: an organization's, for its owners, or a person's own. */
const logPath = (p: Pick<KeysPlace, "kind" | "login">): string =>
  p.kind === "user"
    ? settingsPath("security-log")
    : `${orgSettingsPath(p.login)}/audit-log`;

/**
 * Where their log says all that happened to one secret, theirs or one of their repositories' (githost#1072): when each
 * value was saved and by whom, and when only who gets it changed. Its owners alone can open it, so nobody else is shown
 * the link.
 */
export const secretLogPath = (
  p: Pick<KeysPlace, "kind" | "login">,
  secret: SecretPlace.Place,
): string =>
  `${logPath(p)}?${new URLSearchParams({ secret: SecretPlace.format(secret) })}`;

/**
 * Where their log says who had a key that's removed since (githost#902): all that happened to `key`, wherever it was
 * saved, so one nobody was ever let use has its saving and its removal there. Undefined where which key it was isn't
 * known, and then it's who may use every key.
 */
export const keyLogPath = (
  p: KeysPlace,
  key: { readonly scope: string; readonly number: number } | undefined,
): string =>
  `${logPath(p)}?${key === undefined ? "what=key-use" : `key=${formatKeyId(key)}`}`;

/** Every key and secret saved there and in its repositories, in one list; `find`, those with it in their name. */
export const allSavedPath = (
  p: Pick<KeysPlace, "kind" | "login">,
  find?: string,
): string =>
  `${p.kind === "user" ? settingsPath("saved") : `${orgSettingsPath(p.login)}/saved`}${find === undefined ? "" : `?${new URLSearchParams({ find })}`}`;

/** The list's page. */
export const keysPath = (p: KeysPlace): string =>
  p.kind === "user" ? settingsPath("keys") : `${orgSettingsPath(p.login)}/keys`;
