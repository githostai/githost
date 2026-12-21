// The instance's list of saved disks to remove (saved-disk.ts): each one a codespace's object let go of, as
// the codespace was deleted or a newer save took its place. Nothing in githost can start one that's here.
// A Worker can't remove a Cloudflare snapshot, and a token that could reaches every container in the account.
// So whoever runs the instance removes them, with the sign-in they deploy with, and takes each off the list
// once Cloudflare says it's gone (scripts/selfhost/remove-disks.ts). That deletes what's listed here and
// nothing else, so what writes here decides what is deleted.
//
// Each is an empty object in the folders bucket, `forgotten-disks/<id>`: the same sign-in reads it, and R2 says
// when it was put there. A container can't write one, as it reaches its own runner's folder alone
// (agent-egress.ts prefixOf).

const PREFIX = "forgotten-disks/";
/** A Cloudflare snapshot's id. */
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Put some on the list: a write each. One that's there already stays, with its time put forward. */
async function add(
  folders: { put(key: string, value: string): Promise<unknown> },
  ids: readonly string[],
): Promise<void> {
  await Promise.all(
    ids.map(async (id) => {
      if (ID.test(id)) await folders.put(PREFIX + id, "");
      // Never tried again, as it never could be: Cloudflare drops it after 30 days.
      else console.error("a saved disk's id isn't one: not listed");
    }),
  );
}

export { add };
