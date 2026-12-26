// The form that sets a mirror up (Settings › Mirror): where it pushes as typed, where a key pasted there may go, and
// where to make one.
import type * as KeyPlace from "@githost/lib/key-place";

/** `host/owner/name` as typed or pasted, in its parts; undefined for anything else. */
export function remoteParts(
  typed: string,
): { readonly host: string; readonly path: string } | undefined {
  const [, host, path] =
    /^(?:https:\/\/)?([a-z0-9.-]+)\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(
      typed.trim(),
    ) ?? [];
  return host === undefined || path === undefined
    ? undefined
    : { host: host.toLowerCase(), path };
}

/** Where a key pasted for a mirror may go: that repository, as git signs in, to push and nothing else. */
export const mirrorPlace = (remote: {
  readonly host: string;
  readonly path: string;
}): KeyPlace.Place => ({
  hosts: [remote.host],
  headers: [{ header: "authorization", how: "basic" }],
  calls: [
    {
      name: "push",
      method: "GET",
      path: `/${remote.path}.git/info/refs`,
    },
    {
      name: "push",
      method: "POST",
      path: `/${remote.path}.git/git-receive-pack`,
    },
  ],
});

/** The first name no key here has: MIRROR_KEY, then MIRROR_KEY_2 and on. */
export function freeKeyName(taken: readonly string[]): string {
  const has = new Set(taken.map((n) => n.toUpperCase()));
  let name = "MIRROR_KEY";
  for (let i = 2; has.has(name); i++) name = `MIRROR_KEY_${String(i)}`;
  return name;
}

/**
 * GitHub's page for a new token, with what a mirror needs filled in: to write the repository's contents, and its workflow
 * files, which GitHub counts apart. The person chooses the repository there.
 */
export const GITHUB_TOKEN_PAGE = `https://github.com/settings/personal-access-tokens/new?${new URLSearchParams(
  {
    name: "githost mirror",
    description:
      "Lets githost push a repository on to GitHub. Choose only that repository below.",
    expires_in: "366",
    contents: "write",
    workflows: "write",
  },
).toString()}`;
