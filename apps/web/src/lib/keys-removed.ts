// What a list of keys says once one was removed: that it still works at its service, and where to end it. The hosts
// are gone with the key, so the redirect carries them (`worksat`), stamped as a form's outcome is (lib/flash.ts): a
// link from elsewhere that names a site opens the list without it.

const names = new Intl.ListFormat("en", { type: "conjunction" });

/** Only a key's own name is said back from the address, never other words. */
export const keyNamed = (url: URL): string | undefined =>
  /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.exec(url.searchParams.get("key") ?? "")?.[0];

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
    was: String(key.number),
  });
  for (const host of key.hosts) q.append("worksat", host);
  return `${list}?${q.toString()}`;
}

/** The name and the number of the key `url` says was removed; undefined where it doesn't say, or says no key's name. */
export function removedKey(
  url: URL,
): { readonly name: string; readonly number: number } | undefined {
  const name = keyNamed(url);
  const number = /^[1-9]\d{0,8}$/.exec(url.searchParams.get("was") ?? "")?.[0];
  return url.searchParams.get("did") !== "removed" ||
    name === undefined ||
    number === undefined
    ? undefined
    : { name, number: Number(number) };
}

/** What the list says of the key `url` says was removed. */
export function removedText(url: URL): string {
  const hosts = url.searchParams.getAll("worksat").filter((h) => h !== "");
  const at = hosts.length === 0 ? "its service" : names.format(hosts);
  return `githost has forgotten ${keyNamed(url) ?? "the key"}, and nothing can use it through githost. The key itself still works at ${at} until you end it there.`;
}
