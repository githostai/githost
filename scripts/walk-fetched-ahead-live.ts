// walk-fetched-ahead.ts on a deployed githost, as a test account (githost#1190). It makes one agent, and retires it.
//
//   LIVE_NAME=phone GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-fetched-ahead-live.ts
import { liveCalls } from "./live-calls.ts";
import type { LiveWalk } from "./live.ts";
import { fetchedAhead } from "./walk-fetched-ahead.ts";

export default async function walk(w: LiveWalk): Promise<void> {
  const { step, check } = w;
  const api = liveCalls(w);
  const { login } = (await api("GET", "/api/v3/user")) as { login: string };
  const agent = `ahead-${Date.now().toString(36).slice(-5)}`;
  step("an agent writes, and a browser fetches it ahead");
  try {
    await fetchedAhead(w, { login, agent, api });
  } finally {
    step("takes the agent away");
    const { status } = await w.api("POST", `/users/${login}/${agent}/retire`);
    check(`${agent} is retired`, status < 300, status);
  }
}
