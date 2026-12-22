// The browser a sign-in comes from, as its web session keeps it (credential/web-sessions-ops.ts).
import { requester } from "@githost/lib/requester";
import type * as Credential from "../credential/credential.ts";

/** The browser asking: its user-agent, and its city and country as Cloudflare says, never its address. */
function signInFrom(request: Request): Credential.SignInFrom {
  const { agent, near } = requester(request);
  return {
    agent: agent === "" ? null : agent,
    near: near === "" ? null : near,
  };
}

export { signInFrom };
