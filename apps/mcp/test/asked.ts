// What an agent asks before it goes on, as its Account answers it to a person who may answer.
import type * as Question from "@githost/auth/question";

export const ASKED: Question.View = {
  id: "0123456789abcdef0123",
  state: "open",
  can: ["yes", "no"],
  tool: "Bash",
  input: '{"command":"rm -r build\\nls","run_in_background":true,"odd":1}',
  digest: "ab".repeat(32),
  hidden: null,
  reason: null,
  folder: "/srv/harbor",
  helper: null,
  askedAt: Date.UTC(2026, 11, 14),
  answer: null,
  answeredBy: null,
  through: null,
  answeredAt: null,
  takenAt: null,
  session: "5c8d15a04e8d25ff3c7a",
  missedAt: null,
  held: true,
  rule: null,
  goodUntil: null,
  saidNo: null,
  ended: null,
  endedAt: null,
};
