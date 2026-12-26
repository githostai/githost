// Why a mirror's push didn't go, in words for whoever set it up: the reasons people meet (the host
// refused the key, can't be written with it, has no such repository, wasn't found or didn't answer,
// has commits this one doesn't) said plainly, and the raw text kept for a Details disclosure.
// Its page says them, and so does the notice that it stopped (mirror-ops.ts, tellStopped).
// Matched on what the engine (crates/engine/src/push.rs) and Repo's mirror (mirror-ops.ts) record.

/** A failed push as the page says it: one sentence, and what was recorded. */
export interface PushFailure {
  readonly said: string;
  readonly details: string;
}

/** What was recorded, without the hops' prefixes ("not started: ", "engine: "). */
function bare(error: string): string {
  return error.replace(/^(?:not started: )?(?:engine: )?/, "");
}

/** `error`, a mirror's recorded failure pushing to `host`, in plain words. */
export function pushFailure(error: string, host: string): PushFailure {
  const details = bare(error);
  const status = /the remote answered (\d{3}) to/.exec(details)?.[1];
  const said = ((): string => {
    if (/the remote is public/.test(details))
      return `Anybody can read that repository on ${host}, and this one is private. Nothing was sent. Make it private there, then press Push now on the mirror's page.`;
    if (/couldn't tell whether the remote is private/.test(details))
      return `githost couldn't tell whether that repository on ${host} is private, so nothing was sent.`;
    // githost's own key door, which answers for the key before anything reaches the host.
    const stopped = /"message":"githost: ([^"]+)"/.exec(details)?.[1];
    if (status === "403" && stopped !== undefined)
      return / goes only in /.test(stopped)
        ? `githost stopped the push: the key isn't saved for a Basic sign-in, which is how git sends it. On the key's page, press Change beside where it may go, and choose Basic sign-in under How it's sent.`
        : `githost stopped the push: ${stopped.replace(/\.$/, "")}. Change that on the key's page.`;
    if (status?.startsWith("3") === true)
      return `${host} says that repository has moved. Set the mirror up again with its new address.`;
    if (/pushes only from a Container|no keys can be opened here/.test(details))
      return "This githost doesn't push to other hosts: a mirror pushes from its engine's Container, and it runs without one.";
    if (status === "401")
      return `${host} refused the key. Check it's still valid there, or save a new one and give it to the mirror.`;
    if (status === "403")
      return `The key can't write to that repository on ${host}. Give it write access to the repository's contents there.`;
    if (status === "404")
      return `${host} has no repository at that path that the key can see.`;
    if (
      (status !== undefined && status.startsWith("5")) ||
      /dns|resolve|connect|timed? ?out|unreachable|reset by peer/i.test(details)
    )
      return `${host} wasn't found, or didn't answer.`;
    if (/not a fast-forward/.test(details))
      return `${host} has commits this one doesn't, and a mirror never overwrites them. Bring them here, or remove them there.`;
    if (/has this tag at another commit/.test(details))
      return `A tag on ${host} points at another commit, and a mirror doesn't move tags.`;
    if (/can't reach this repository now/.test(details))
      return "Whoever set the mirror up can't reach this repository now, and it's private, so nothing was sent. To go on, stop mirroring, then set it up again with a key of your own.";
    if (/couldn't tell whether whoever set the mirror up/.test(details))
      return "githost couldn't tell whether whoever set the mirror up can still reach this repository, so nothing was sent.";
    if (/isn't public/.test(details) && !/nothing was sent/.test(details))
      return "This repository is private now, and the mirror was set up when it was public. To go on, press Push now on the mirror's page.";
    if (
      /isn't given to the mirror|given to the mirror by someone else/.test(
        details,
      )
    )
      return "The key it pushes with isn't given to the mirror now.";
    return `${host} didn't take the push.`;
  })();
  return { said, details };
}
