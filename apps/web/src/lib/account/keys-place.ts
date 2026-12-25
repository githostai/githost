import { orgSettingsPath, settingsPath } from "../format.ts";

/** Whose keys: the viewer's own, or those of an organization they own. */
export interface KeysPlace {
  readonly kind: "user" | "organization";
  readonly id: number;
  readonly login: string;
}

/** The entries of their log about who may use a key: who had one that's removed since (githost#902). */
export const keyUsesLogPath = (p: KeysPlace): string =>
  `${p.kind === "user" ? settingsPath("security-log") : `${orgSettingsPath(p.login)}/audit-log`}?what=key-use`;

/** The list's page. */
export const keysPath = (p: KeysPlace): string =>
  p.kind === "user" ? settingsPath("keys") : `${orgSettingsPath(p.login)}/keys`;
