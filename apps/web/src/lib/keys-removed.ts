// What a list of keys says once one was removed: that it still works at its service, and where to end it. The hosts
// are gone with the key, so the redirect carries them (`worksat`) and its number (`keygone`), stamped as a form's outcome
// is (lib/flash.ts): a link from elsewhere that names a site, or a key still here, opens the list without either.

const names = new Intl.ListFormat("en", { type: "conjunction" });

/** Only a key's own name is said back from the address, never other words. */
export const keyNamed = (url: URL): string | undefined =>
  /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.exec(url.searchParams.get("key") ?? "")?.[0];

/** Whether `url` speaks of a key that `keys` still lists: a link from elsewhere, or one saved again since. */
export const stillListed = (
  url: URL,
  keys: readonly { readonly name: string }[],
): boolean => {
  const name = keyNamed(url);
  return name !== undefined && keys.some((k) => k.name === name);
};

/** The list, once `key` is removed from it. */
export function removedPath(
  list: string,
  key: {
    readonly name: string;
    readonly number: number;
    readonly hosts: readonly string[];
  },
): string {
  const q = new URLSearchParams({
    did: "removed",
    key: key.name,
    keygone: String(key.number),
  });
  for (const host of key.hosts) q.append("worksat", host);
  return `${list}?${q.toString()}`;
}

/**
 * The key `url` says was removed; undefined where it doesn't say, or says no key's name. Its number only where githost's
 * own redirect brought the reader here: without it, nothing is left out of where else the name is saved.
 */
export function removedKey(
  url: URL,
): { readonly name: string; readonly number: number | undefined } | undefined {
  const name = keyNamed(url);
  const number = /^[1-9]\d{0,8}$/.exec(
    url.searchParams.get("keygone") ?? "",
  )?.[0];
  return url.searchParams.get("did") !== "removed" || name === undefined
    ? undefined
    : { name, number: number === undefined ? undefined : Number(number) };
}

/**
 * What the list says of the key `url` says was removed: only of the one that was here. `others` is how many other places
 * still save its name ("2 other places", lib/account/also-saved.ts otherPlaces), listed below it: then it's said here,
 * since this is where somebody in a hurry stops reading (githost#902).
 */
export function removedText(url: URL, others?: string): string {
  const hosts = url.searchParams.getAll("worksat").filter((h) => h !== "");
  const at = hosts.length === 0 ? "its service" : names.format(hosts);
  const gone = `githost has forgotten the ${keyNamed(url) ?? "key"} saved here`;
  return `${gone}${others === undefined ? ", and nothing can use that one anymore." : `. The name is still saved in ${others}, listed below.`} The key itself still works at ${at} until you end it there.`;
}
