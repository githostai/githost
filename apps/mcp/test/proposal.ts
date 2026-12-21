// A proposal as auth answers it, for the tests of what a chat proposes.
import type * as Proposal from "@githost/auth/proposal";

const PROPOSAL: Proposal.View = {
  id: "0123456789abcdef0123456789abcdef",
  words: "A field guide to our valley's birds, for my walking group.",
  understood: null,
  repository: {
    owner: "mona",
    name: "field-guide",
    visibility: "private",
    exists: false,
  },
  lead: "lead",
  budget: 20_000_000,
  client: "Claude (claude.ai)",
  version: 3,
  createdAt: 1,
  expiresAt: 2,
  plan: null,
  pressedAt: null,
  made: {},
  stopped: null,
  doneAt: null,
  state: "open",
};

export { PROPOSAL };
