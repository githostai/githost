// What a mirror's push needs from the keys, one call. The key is the keys object's say-so
// (KeysClient.mirrorKey): only this repository's own key, and only while it's given to the mirror; taken
// away, the next push doesn't start and the door's next use fails.
import type { MirrorKey } from "@githost/engine/contract";
import type * as KeyPlace from "@githost/lib/key-place";
import * as KeysClient from "../keys/keys-client.ts";
import * as KeysTold from "../keys/keys-told.ts";
import type * as Repo from "../repo/repo.ts";

/** The saved key `name` as a push takes it, where it may go, and who gave it to the mirror; null unless it's given now. */
async function mirrorKeyOf(
  context: Repo.Context,
  name: string,
): Promise<{
  readonly key: MirrorKey;
  readonly place: KeyPlace.Place;
  readonly givenBy: number;
} | null> {
  const { repoId } = context.entity;
  const { key, place, givenBy } = await KeysClient.mirrorKey(
    await KeysTold.accessOf(context),
    { repoId },
    name,
  );
  if (key === null || givenBy === null) return null;
  return {
    key: {
      key: key.key,
      name: key.name,
      shape: { ...key.shape },
      hosts: [...key.hosts],
    },
    // Not said just after a deploy, by an object still on the release before: then its hosts are all that's judged here,
    // and the key door judges the rest as the push goes. A push mustn't take it for a key that isn't given.
    place: place ?? {
      hosts: key.hosts,
      headers: [{ header: "authorization", how: "basic" }],
      calls: null,
    },
    givenBy,
  };
}

export { mirrorKeyOf };
