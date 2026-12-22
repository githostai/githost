// The instance's list of saved disks to remove (saved-disk.ts): each one a codespace's object let go of, as
// the codespace was deleted or a newer save took its place. Nothing in githost can start one that's here.
// A Worker can't remove a Cloudflare snapshot, and a token that could reaches every container in the account.
// So whoever runs the instance removes them, with the sign-in they deploy with, and takes each off the list
// once Cloudflare says it's gone (scripts/selfhost/remove-disks.ts). That deletes what's listed here and
// nothing else, so what writes here decides what is deleted.
//
// Each is an empty object in the folders bucket, `forgotten-disks/<id>`: the same sign-in reads it, and R2 says
// when it was put there. Its custom metadata says whose it was and why it's here, so a disk let go of by a fault
// doesn't look like one somebody deleted: `codespace` and `owner`, their ids; `why`, "replaced", "person",
// "unused" or "access" (saved-disk.ts LetGo); and `at`, when. One that doesn't say why is left for somebody to look at. A container can't write one, as it reaches its own runner's folder alone
// (agent-egress.ts prefixOf).
import type { Owed } from "./saved-disk.ts";

/** Whose disks they are, as far as the object knows. */
interface Whose {
  readonly codespace: string | undefined;
  readonly owner: number | undefined;
}

const PREFIX = "forgotten-disks/";
/** A Cloudflare snapshot's id. */
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Put some on the list: a write each. One that's there already stays, with its time put forward. */
async function add(
  folders: {
    put(
      key: string,
      value: string,
      options: { customMetadata: Record<string, string> },
    ): Promise<unknown>;
  },
  { codespace, owner }: Whose,
  disks: readonly Owed[],
): Promise<void> {
  await Promise.all(
    disks.map(async ({ id, why, at }) => {
      if (ID.test(id))
        await folders.put(PREFIX + id, "", {
          customMetadata: {
            ...(codespace === undefined ? {} : { codespace }),
            ...(owner === undefined ? {} : { owner: String(owner) }),
            ...(why === undefined ? {} : { why }),
            at: new Date(at).toISOString(),
          },
        });
      // Never tried again, as it never could be: Cloudflare drops it after 30 days.
      else console.error("a saved disk's id isn't one: not listed");
    }),
  );
}

export { add };
