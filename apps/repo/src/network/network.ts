// The Network Domain's contract: one object per fork network, named
// `n<rootRepoId>`, holding who borrows which pack. Only repo calls it, under its own `network` seal:
// no other Worker binds the class.

import { MAX_LEDGER_KEYS } from "./network-routes.ts";

/** POST /borrow and POST /release: a holder (a repository id) and the pack keys it takes or gives back. */
interface NetworkHolding {
  readonly holder: number;
  readonly keys: readonly string[];
}

/** POST /release's answer: the keys no one holds any longer, for the caller to delete from R2. */
interface NetworkReleased {
  readonly deletable: readonly string[];
}

/** The object's name for network `networkId`. */
const networkName = (networkId: number): string => "n" + String(networkId);

/** The repository whose prefix holds `key` (`r<id>/…`, or `lfs/r<id>/…`), or undefined for a key that is neither a pack's nor a Git LFS file's. */
function ownerOf(key: string): number | undefined {
  const m = /^(?:lfs\/)?r(\d+)\//.exec(key);
  return m?.[1] === undefined ? undefined : Number(m[1]);
}

export type { NetworkHolding as Holding, NetworkReleased as Released };
export { MAX_LEDGER_KEYS, networkName, ownerOf };
