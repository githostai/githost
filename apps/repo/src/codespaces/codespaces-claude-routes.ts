// The codespaces-claude aspect's routes, within an account's keys object (`a<id>`): Claude's runtime credential
// and the login's lease (codespaces-claude.ts). api's alone, on its `codespaces-claude` claim, which it makes only
// from auth's answer about the agent the engine's claim names.
import { service, type Route } from "@githost/lib/route-table";

const API = [service(["api"], "codespaces-claude")];
const AUTH = [service(["auth"], "codespaces-claude")];

const CODESPACES_CLAUDE_ROUTES: readonly Route[] = [
  {
    aspect: "codespaces-claude",
    method: "POST",
    path: "/codespaces/claude/runtime",
    accepts: API,
    subrequests: 0,
    summary:
      "CodespacesClaude.RuntimeAsk: this level's CLAUDE_CODE_OAUTH_TOKEN, else ANTHROPIC_API_KEY, of those chosen for that agent and for where it works (`at`), as its box: CodespacesClaude.Runtime.",
    // Rows: 1 R / 0 W at either size (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 5, written: 0 },
  },
  {
    aspect: "codespaces-claude",
    method: "POST",
    path: "/codespaces/claude/kept",
    accepts: AUTH,
    subrequests: 0,
    summary:
      "CodespacesClaude.RuntimeAsk: whether /runtime would answer that agent a credential, for auth's pick of where its session starts: CodespacesClaude.RuntimeKept, never a box.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "codespaces-claude",
    method: "POST",
    path: "/codespaces/claude/login/holder",
    accepts: AUTH,
    subrequests: 0,
    summary:
      "Whether a login is kept here and which agent holds its lease, until when, for auth to tell the person whose it is: CodespacesClaude.LoginHolding, never a box.",
    rows: { read: 2, written: 0 },
  },
  {
    aspect: "codespaces-claude",
    method: "POST",
    path: "/codespaces/claude/login/ask",
    accepts: API,
    subrequests: 0,
    summary:
      "CodespacesClaude.LoginAsk: the login and its lease, once per container start. CodespacesClaude.LoginGiven.",
    // Rows: 11 R / 6 W beside a few starts remembered, 34 R / 12 W beside 800, half gone silent (it forgets FORGET_AT_ONCE of those at most) (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 45, written: 20 },
  },
  {
    aspect: "codespaces-claude",
    method: "POST",
    path: "/codespaces/claude/login/hold",
    accepts: API,
    subrequests: 0,
    summary:
      "CodespacesClaude.LoginHold: the lease renewed, a refreshed pair written back. CodespacesClaude.LoginHeld.",
    // Rows: 6 R / 3 W at either size (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 10, written: 5 },
  },
  {
    aspect: "codespaces-claude",
    method: "POST",
    path: "/codespaces/claude/login/release",
    accepts: API,
    subrequests: 0,
    summary:
      "CodespacesClaude.LoginRelease: the holder lets the lease go. 204.",
    // Rows: 4 R / 3 W at either size (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 5, written: 5 },
  },
  {
    aspect: "codespaces-claude",
    method: "POST",
    path: "/codespaces/claude/login/refuse",
    accepts: API,
    subrequests: 0,
    summary:
      "CodespacesClaude.LoginRefuse: an agent that may no longer hold it loses its lease. 204.",
    // Rows: 1 R / 0 W at either size, with no lease of its (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 5, written: 5 },
  },
];

export { CODESPACES_CLAUDE_ROUTES };
