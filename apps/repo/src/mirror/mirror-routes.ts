// Repo's `/mirror` (mirror-http.ts): a repository's mirror, for its admins.
import { principal, type Route } from "@githost/lib/route-table";

const MIRROR_ROUTES: readonly Route[] = [
  {
    aspect: "mirror",
    method: "GET",
    path: "/mirror",
    accepts: [principal],
    subrequests: 1,
    // The mirror's one row: 1 read beside 2 tags or 200 (mirror.test.ts), and the caller's standing.
    rows: { read: 20, written: 0 },
    summary:
      "The repository's mirror (members:admin): Mirror.View, or null when it has none.",
  },
  {
    aspect: "mirror",
    method: "PUT",
    path: "/mirror",
    accepts: [principal],
    subrequests: 2,
    // The mirror's one row set and its first push queued: 7 read and 5 written beside 2 tags or 200
    // (mirror.test.ts), and the caller's standing.
    rows: { read: 60, written: 20 },
    summary:
      "Set up the mirror (members:admin, a person): Mirror.PutBody. Its default branch and v* tags go to the remote from now on. 201 or 200 Mirror.View, and a first push. 422 key-not-given when the key isn't given to the mirror or doesn't go to the remote's host. can (1), the keys object (1).",
  },
  {
    aspect: "mirror",
    method: "DELETE",
    path: "/mirror",
    accepts: [principal],
    subrequests: 1,
    // The mirror's one row deleted: 2 read and 1 written beside 2 tags or 200 (mirror.test.ts), and the
    // caller's standing.
    rows: { read: 40, written: 10 },
    summary:
      "No mirror anymore (members:admin): nothing is pushed after. 204; 404 when there was none.",
  },
  {
    aspect: "mirror",
    method: "POST",
    path: "/mirror/push",
    accepts: [principal],
    subrequests: 1,
    // The mirror's one row made due: 4 read and 1 written beside 2 tags or 200 (mirror.test.ts), and the
    // caller's standing.
    rows: { read: 40, written: 10 },
    summary:
      "Push now (members:admin): 202 Mirror.View, pending. A repository made private since the mirror was set up goes on only once a person asks here. 404 when there's no mirror.",
  },
];

export { MIRROR_ROUTES };
