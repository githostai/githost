// The subscriptions aspect's routes, within the repository's object `r<repoId>`: can() once (one
// subrequest), then local SQL, and for the watchers of one that isn't public, who reads it. A write's Inbox copy follows on the outbox stream, in its transaction.
import {
  FRONTS,
  anonymous,
  job,
  principal,
  type Route,
  service,
} from "@githost/lib/route-table";
import { MAX_SKIP } from "@githost/lib/page-skip";

const mine = [principal, service(FRONTS, "collab")];

const SUBSCRIPTIONS_ROUTES: readonly Route[] = [
  {
    aspect: "subscriptions",
    method: "GET",
    path: "/subscription",
    accepts: mine,
    subrequests: 1,
    summary:
      "Whether the caller watches this repository, and since when (metadata:read). Subscriptions.Val.",
    // Measured 2 R, beside 5 watchers and 150.
    rows: { read: 5, written: 0 },
  },
  {
    aspect: "subscriptions",
    method: "PUT",
    path: "/subscription",
    accepts: mine,
    subrequests: 1,
    summary:
      "The caller watches this repository, as GitHub's watching (metadata:read); again changes nothing. Subscriptions.Val.",
    // Measured 9 R / 7 W with its count and the Inbox's copy, beside 5 watchers and 150.
    rows: { read: 12, written: 9 },
  },
  {
    aspect: "subscriptions",
    method: "DELETE",
    path: "/subscription",
    accepts: mine,
    subrequests: 1,
    summary:
      "The caller stops watching this repository (metadata:read). 204, also when they weren't.",
    // Measured 11 R / 6 W with its count and the Inbox's copy, beside 5 watchers and 150.
    rows: { read: 14, written: 8 },
  },
  {
    aspect: "subscriptions",
    method: "GET",
    path: "/subscribers",
    accepts: [anonymous, job, ...mine],
    subrequests: 3,
    summary:
      "Who watches this repository, by account id (metadata:read): ?after=&limit=≤100&skip=. Unless it's public, only those who read it now: the Tenant's roles, 64 accounts a call (≤2). Subscriptions.Page.",
    // A page of at most 100 (measured 101 R), and each watcher a numbered page passes over (skip, at
    // most MAX_SKIP), one row each: a cursor passes over none.
    rows: {
      read: 110,
      written: 0,
      each: { read: 1, written: 0, most: MAX_SKIP },
    },
  },
];

export { SUBSCRIPTIONS_ROUTES };
