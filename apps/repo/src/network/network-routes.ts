// The Network Domain's routes. Paths are within the object, `n<rootId>`.
// Only repo calls them, under S(repo, "network"); each makes no subrequest.
import { service, type Route } from "@githost/lib/route-table";

const NETWORK = service(["repo"], "network");

/** Most keys one borrow or release names: one bounded call (plat-limits2's choke-points row 10). */
const MAX_LEDGER_KEYS = 1000;

const NETWORK_ROUTES: readonly Route[] = [
  {
    aspect: "network",
    method: "POST",
    path: "/borrow",
    accepts: [NETWORK],
    subrequests: 0,
    // Each key is one row written (pack_borrows); measured at 10 and 1,000 (network-rows.test.ts).
    rows: {
      read: 10,
      written: 10,
      each: { read: 0, written: 1, most: MAX_LEDGER_KEYS },
    },
    summary:
      "{holder, keys} (≤ 1000): the holder borrows each key (its own are skipped). 204. A fork's creation, and a refs copy step that met a newer pack.",
  },
  {
    aspect: "network",
    method: "POST",
    path: "/release",
    accepts: [NETWORK],
    subrequests: 0,
    // Each key reads its borrows and orphans and writes one: measured at 10 and 1,000.
    rows: {
      read: 20,
      written: 10,
      each: { read: 2, written: 1, most: MAX_LEDGER_KEYS },
    },
    summary:
      "{holder, keys} (≤ 1000) → {deletable}: the keys no one holds any longer, for the caller to delete. An owner's key still borrowed becomes an orphan, deleted with its last borrow.",
  },
];

export { MAX_LEDGER_KEYS, NETWORK, NETWORK_ROUTES };
