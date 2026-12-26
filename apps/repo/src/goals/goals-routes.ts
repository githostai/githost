// The goals aspect's route, within the repository's object `r<repoId>` (githost#1131).
import { type Route, service } from "@githost/lib/route-table";

const GOALS_ROUTES: readonly Route[] = [
  {
    aspect: "goals",
    method: "POST",
    path: "/goals",
    accepts: [service(["auth"], "goal/issue")],
    subrequests: 1,
    summary:
      "auth, acting for an agent whose goal was set or ended: the issue or pull request here that is its goal ({ownerId, chain, goal: {number, setBy, setByPerson} | null, at}), so that what whoever set it writes there wakes it (hearUnnamed). Kept only when that number exists here and the agent can read this repository now (as POST /spend/goal, 1); otherwise it's kept as none, and `accepted: false` has auth tell it again a while later. Only auth hears which. An older telling changes nothing. Never exported, and shown only to somebody whose comment would wake the agent (`viewer.hears`).",
    // The number looked up, and the agent's one row with its indexes.
    rows: { read: 12, written: 8 },
  },
];

export { GOALS_ROUTES };
